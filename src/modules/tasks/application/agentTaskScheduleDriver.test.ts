import { createAgentTaskScheduleDriver } from './agentTaskScheduleDriver'
import type { AgentTaskSchedulerTickResult } from './agentTaskScheduler'

const processed: AgentTaskSchedulerTickResult = { kind: 'processed', reconciled: 0, claimed: 0,
  dispatched: 0, accepted: 0, needsReview: 0, conflicts: 0, reconciledClaimIds: [] }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function settle() { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }

function fixture() {
  let time = 1_000
  const clock = { now: jest.fn(() => time) }
  const tick = jest.fn<Promise<AgentTaskSchedulerTickResult>, [{ readonly signal?: AbortSignal }?]>(async () => processed)
  const readRecoveryClaimIds = jest.fn<Promise<readonly string[]>, [{ now: number; signal?: AbortSignal }]>(async () => [])
  const readNextWakeAt = jest.fn<Promise<number | null>, [{ now: number; signal?: AbortSignal }]>(async () => null)
  const onError = jest.fn()
  const onTick = jest.fn()
  const timers: { callback: () => void; delay: number; cancel: jest.Mock }[] = []
  const setTimer = jest.fn((callback: () => void, delay: number) => {
    const timer = { callback, delay, cancel: jest.fn() }
    timers.push(timer)
    return timer
  })
  const driver = createAgentTaskScheduleDriver({ clock, scheduler: { tick },
    wakeups: { readRecoveryClaimIds, readNextWakeAt }, onError, onTick, setTimer })
  return { driver, clock, tick, readRecoveryClaimIds, readNextWakeAt, onError, onTick, setTimer, timers, setTime(value: number) { time = value } }
}

test('does not read, tick or schedule before startup or while backgrounded', async () => {
  const f = fixture()
  await f.driver.refresh()
  await f.driver.start(false)
  await f.driver.refresh()
  expect(f.tick).not.toHaveBeenCalled()
  expect(f.readNextWakeAt).not.toHaveBeenCalled()
  expect(f.setTimer).not.toHaveBeenCalled()
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'background', nextWakeAt: null })
  f.driver.stop()
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'inactive', nextWakeAt: null })
})

test('foreground startup reconciles first, then owns one persisted deadline', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValue(1_250)
  await f.driver.start(true)
  expect(f.tick).toHaveBeenCalledTimes(1)
  expect(f.readNextWakeAt).toHaveBeenCalledWith({ now: 1_000, signal: expect.anything(), recoveryClaimIds: [] })
  expect(f.tick.mock.invocationCallOrder[0]).toBeLessThan(f.readNextWakeAt.mock.invocationCallOrder[0])
  expect(f.timers).toHaveLength(1)
  expect(f.timers[0].delay).toBe(250)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'scheduled', nextWakeAt: 1_250, lastTick: processed })
  await f.driver.start(true)
  await f.driver.setForeground(true)
  expect(f.tick).toHaveBeenCalledTimes(1)
  f.driver.stop()
  expect(f.timers[0].cancel).toHaveBeenCalledTimes(1)
})

test('a deadline invokes the same coordinator and clears itself when no wakeup remains', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValueOnce(1_250).mockResolvedValue(null)
  await f.driver.start(true)
  f.setTime(1_250)
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.readNextWakeAt).toHaveBeenLastCalledWith({ now: 1_250, signal: expect.anything(), recoveryClaimIds: [] })
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'idle', nextWakeAt: null })
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  f.driver.stop()
})

test('a plan or durable-run event replaces the deadline without adding a second worker', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValueOnce(1_250).mockResolvedValueOnce(2_000)
  await f.driver.start(true)
  await f.driver.refresh()
  expect(f.timers).toHaveLength(2)
  expect(f.timers[0].cancel).toHaveBeenCalledTimes(1)
  expect(f.timers[1].delay).toBe(1_000)
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  f.driver.stop()
})

test('events during a tick coalesce into one follow-up before reading the deadline', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>()
  f.tick.mockReturnValueOnce(gate.promise)
  const started = f.driver.start(true)
  await settle()
  const events = Array.from({ length: 12 }, () => f.driver.refresh())
  expect(events.every(event => event === started)).toBe(true)
  expect(f.tick).toHaveBeenCalledTimes(1)
  gate.resolve(processed)
  await Promise.all(events)
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.readNextWakeAt).toHaveBeenCalledTimes(1)
  expect(f.driver.getSnapshot().phase).toBe('idle')
  f.driver.stop()
})

test('an event during a deadline read discards that read and uses the latest tick', async () => {
  const f = fixture(), gate = deferred<number | null>()
  f.readNextWakeAt.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(2_000)
  const started = f.driver.start(true)
  await settle()
  const refreshed = f.driver.refresh()
  gate.resolve(1_250)
  await refreshed
  await started
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.timers).toHaveLength(1)
  expect(f.timers[0].delay).toBe(1_000)
  f.driver.stop()
})

test('leaving foreground before the startup microtask prevents admission entirely', async () => {
  const f = fixture()
  const started = f.driver.start(true)
  await f.driver.setForeground(false)
  await started
  expect(f.tick).not.toHaveBeenCalled()
  expect(f.readNextWakeAt).not.toHaveBeenCalled()
  expect(f.setTimer).not.toHaveBeenCalled()
  f.driver.stop()
})

test('background cancels both the foreground timer and an in-flight tick signal', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>()
  f.readNextWakeAt.mockResolvedValue(1_250)
  await f.driver.start(true)
  f.tick.mockReturnValueOnce(gate.promise)
  const refreshed = f.driver.refresh()
  await settle()
  const signal = f.tick.mock.calls[1][0]?.signal
  expect(signal?.aborted).toBe(false)
  await f.driver.setForeground(false)
  expect(signal?.aborted).toBe(true)
  expect(f.timers[0].cancel).toHaveBeenCalledTimes(1)
  gate.resolve(processed)
  await refreshed
  expect(f.readNextWakeAt).toHaveBeenCalledTimes(1)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'background', nextWakeAt: null })
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  f.driver.stop()
})

test('foreground return waits for cancelled work, then reconciles once with a fresh signal', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>()
  f.tick.mockReturnValueOnce(gate.promise)
  const started = f.driver.start(true)
  await settle()
  const oldSignal = f.tick.mock.calls[0][0]?.signal
  await f.driver.setForeground(false)
  const resumed = f.driver.setForeground(true)
  expect(f.tick).toHaveBeenCalledTimes(1)
  gate.resolve(processed)
  await resumed
  await started
  expect(oldSignal?.aborted).toBe(true)
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.tick.mock.calls[1][0]?.signal).not.toBe(oldSignal)
  expect(f.tick.mock.calls[1][0]?.signal?.aborted).toBe(false)
  expect(f.readNextWakeAt).toHaveBeenCalledTimes(1)
  f.driver.stop()
})

test('a stopped lifecycle cannot arm a late deadline, including after restart', async () => {
  const f = fixture(), gate = deferred<number | null>()
  f.readNextWakeAt.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(3_000)
  const first = f.driver.start(true)
  await settle()
  const oldSignal = f.readNextWakeAt.mock.calls[0][0].signal
  f.driver.stop()
  const second = f.driver.start(true)
  gate.resolve(1_250)
  await Promise.all([first, second])
  expect(oldSignal?.aborted).toBe(true)
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.timers).toHaveLength(1)
  expect(f.timers[0].delay).toBe(2_000)
  f.driver.stop()
})

test('a stopped in-flight failure is not reported as a new lifecycle failure', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>()
  f.tick.mockReturnValueOnce(gate.promise)
  const first = f.driver.start(true)
  await settle()
  f.driver.stop()
  const second = f.driver.start(true)
  gate.reject(new Error('Old lifecycle failure'))
  await Promise.all([first, second])
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'idle', error: undefined })
  expect(f.onError).not.toHaveBeenCalled()
  f.driver.stop()
})

test('a restart after process has observed failure receives only its new worker result', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>(), error = new Error('Retired tick failure')
  f.tick.mockReturnValueOnce(gate.promise)
  const old = f.driver.start(true).catch(value => value)
  await settle()
  let restarted: Promise<unknown> | undefined
  void gate.promise.catch(() => {
    // Registered after process began awaiting gate: process observes the error
    // first, but the lifecycle changes before its pending finally runs.
    f.driver.stop()
    restarted = f.driver.start(true).then(() => 'replacement ready', value => value)
  })
  gate.reject(error)
  await settle()
  expect(await restarted).toBe('replacement ready')
  await old
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'idle', error: undefined })
  f.driver.stop()
})

test('a retired timer does not report an observed error into its replacement lifecycle', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>(), error = new Error('Retired timer failure')
  f.readNextWakeAt.mockResolvedValueOnce(1_250).mockResolvedValue(null)
  await f.driver.start(true)
  f.tick.mockReturnValueOnce(gate.promise)
  f.setTime(1_250)
  f.timers[0].callback()
  await settle()
  let restarted: Promise<unknown> | undefined
  void gate.promise.catch(() => {
    f.driver.stop()
    restarted = f.driver.start(true).then(() => 'replacement ready', value => value)
  })
  gate.reject(error)
  await settle()
  expect(await restarted).toBe('replacement ready')
  expect(f.onError).not.toHaveBeenCalled()
  expect(f.tick).toHaveBeenCalledTimes(3)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'idle', error: undefined })
  f.driver.stop()
})

test('a late timer from before stop/start cannot tick the new lifecycle', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValueOnce(1_250).mockResolvedValueOnce(2_000)
  await f.driver.start(true)
  f.driver.stop()
  await f.driver.start(true)
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'scheduled', nextWakeAt: 2_000 })
  f.driver.stop()
})

test('a registration-time mirror callback retires its returned handle and coalesces one new tick', async () => {
  const f = fixture(), cancel = jest.fn()
  f.readNextWakeAt.mockResolvedValueOnce(1_000).mockResolvedValue(null)
  f.setTimer.mockImplementationOnce(callback => { callback(); return { callback, delay: 0, cancel } })
  await f.driver.start(true)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'idle', nextWakeAt: null })
  f.driver.stop()
})

test('a very long deadline checks the clock without polling the coordinator or shortening the logical deadline', async () => {
  const f = fixture(), deadline = 1_000 + 2_147_483_647 + 100
  f.readNextWakeAt.mockResolvedValue(deadline)
  await f.driver.start(true)
  expect(f.timers[0].delay).toBe(60_000)
  f.setTime(1_000 + 2_147_483_647)
  f.timers[0].callback()
  await settle()
  expect(f.timers[0].cancel).toHaveBeenCalledTimes(1)
  expect(f.timers[1].delay).toBe(100)
  expect(f.tick).toHaveBeenCalledTimes(1)
  expect(f.readNextWakeAt).toHaveBeenCalledTimes(1)
  expect(f.readRecoveryClaimIds).toHaveBeenCalledTimes(1)
  expect(f.onTick).toHaveBeenCalledTimes(1)
  expect(f.driver.getSnapshot().nextWakeAt).toBe(deadline)
  f.driver.stop()
})

test('a foreground clock jump crosses a distant deadline without an AppState or task event', async () => {
  const f = fixture(), deadline = 1_000 + 86_400_000
  f.readNextWakeAt.mockResolvedValueOnce(deadline)
  await f.driver.start(true)
  expect(f.timers[0].delay).toBe(60_000)
  f.setTime(500) // rollback during a clock check must not trigger work
  f.timers[0].callback()
  await settle()
  expect(f.timers[1].delay).toBe(60_000)
  expect(f.tick).toHaveBeenCalledTimes(1)
  f.setTime(deadline + 1)
  f.timers[0].callback()
  f.timers[1].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.readNextWakeAt).toHaveBeenLastCalledWith({ now: deadline + 1, signal: expect.anything(), recoveryClaimIds: [] })
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'idle', nextWakeAt: null })
  f.driver.stop()
})

test.each(['clock', 'timer'])('a failed foreground %s check reports once and remains recoverable', async origin => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValue(100_000)
  await f.driver.start(true)
  if (origin === 'clock') f.clock.now.mockReturnValueOnce(NaN)
  else f.setTimer.mockImplementationOnce(() => { throw new Error('Synthetic rearm failure') })
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(1)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'failed', nextWakeAt: null, error: expect.any(Error) })
  expect(f.onError).toHaveBeenCalledTimes(1)
  await f.driver.refresh()
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'scheduled', nextWakeAt: 100_000, error: undefined })
  f.driver.stop()
})

test('backgrounding retires a pending clock check even if its callback has already been queued', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValue(100_000)
  await f.driver.start(true)
  f.timers[0].callback()
  await f.driver.setForeground(false)
  await settle()
  expect(f.timers).toHaveLength(1)
  expect(f.timers[0].cancel).toHaveBeenCalledTimes(1)
  expect(f.driver.getSnapshot().phase).toBe('background')
  expect(f.tick).toHaveBeenCalledTimes(1)
  f.driver.stop()
})

test('a clock rollback uses a fresh clock before rearming the same occurrence', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValue(1_250)
  await f.driver.start(true)
  f.setTime(750)
  f.timers[0].callback()
  await settle()
  expect(f.readNextWakeAt).toHaveBeenLastCalledWith({ now: 750, signal: expect.anything(), recoveryClaimIds: [] })
  expect(f.timers[1].delay).toBe(500)
  f.driver.stop()
})

test('a rollback during the wakeup read cannot turn a short lease into a distant clock check', async () => {
  const f = fixture()
  f.setTime(91_000)
  f.readNextWakeAt.mockImplementationOnce(async ({ now }) => {
    f.setTime(1_000)
    return now + 60_000
  })
  await f.driver.start(true)
  expect(f.timers[0].delay).toBe(60_000)
  f.setTime(61_000)
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.driver.getSnapshot().phase).toBe('idle')
  f.driver.stop()
})

test('an overdue persisted wakeup yields through a zero deadline to drain the next bounded batch', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValueOnce(500).mockResolvedValue(null)
  await f.driver.start(true)
  expect(f.timers[0].delay).toBe(0)
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.driver.getSnapshot().phase).toBe('idle')
  f.driver.stop()
})

test.each(['busy', 'inactive', 'background', 'cancelled'] as const)('a %s coordinator result does not start a retry polling loop', async kind => {
  const f = fixture()
  f.tick.mockResolvedValue({ ...processed, kind })
  await f.driver.start(true)
  expect(f.readNextWakeAt).not.toHaveBeenCalled()
  expect(f.setTimer).not.toHaveBeenCalled()
  expect(f.driver.getSnapshot().lastTick?.kind).toBe(kind)
  f.driver.stop()
})

test('a current tick failure rejects explicit refresh and waits for an actual retry event', async () => {
  const f = fixture(), error = new Error('Synthetic persistence failure')
  f.tick.mockRejectedValueOnce(error)
  await expect(f.driver.start(true)).rejects.toBe(error)
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(1)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'failed', nextWakeAt: null, error })
  expect(f.onError).not.toHaveBeenCalled()
  await f.driver.refresh()
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'idle', error: undefined })
  f.driver.stop()
})

test('a timer-originated failure reaches the configured feedback once and does not retry itself', async () => {
  const f = fixture(), error = new Error('Synthetic deadline read failure')
  f.readNextWakeAt.mockResolvedValueOnce(1_250).mockRejectedValueOnce(error)
  await f.driver.start(true)
  f.setTime(1_250)
  f.timers[0].callback()
  await settle()
  expect(f.onError).toHaveBeenCalledTimes(1)
  expect(f.onError).toHaveBeenCalledWith(error)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'failed', nextWakeAt: null, error })
  expect(f.timers).toHaveLength(1)
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  f.driver.stop()
})

test.each([undefined, NaN, Infinity, -1, 0.5])('invalid wakeup %s fails without a fallback timer', async value => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValue(value as number)
  await expect(f.driver.start(true)).rejects.toThrow('Invalid scheduled task wakeup')
  expect(f.setTimer).not.toHaveBeenCalled()
  expect(f.driver.getSnapshot().phase).toBe('failed')
  f.driver.stop()
})

test('an invalid clock and timer creation error stay visible and do not retain a deadline', async () => {
  const f = fixture()
  f.clock.now.mockReturnValueOnce(NaN)
  await expect(f.driver.start(true)).rejects.toThrow('Invalid scheduled task clock')
  f.readNextWakeAt.mockResolvedValue(1_250)
  const error = new Error('Synthetic timer registration failure')
  f.setTimer.mockImplementationOnce(() => { throw error })
  await expect(f.driver.refresh()).rejects.toBe(error)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'failed', nextWakeAt: null, error })
  f.driver.stop()
})

test('a refresh during a failing worker is retained at the settlement boundary', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>()
  f.tick.mockReturnValueOnce(gate.promise)
  const first = f.driver.start(true)
  await settle()
  const event = f.driver.refresh()
  gate.reject(new Error('First tick failed'))
  await expect(first).rejects.toThrow('First tick failed')
  await expect(event).rejects.toThrow('First tick failed')
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(2)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'idle', error: undefined })
  f.driver.stop()
})

test('destructured lifecycle commands remain independent of a receiver object', async () => {
  const f = fixture()
  const { start, setForeground, stop } = f.driver
  await start(false)
  await start(true)
  await setForeground(false)
  stop()
  expect(f.tick).toHaveBeenCalledTimes(1)
})

test('the default core timer is released on background and never dispatches while inactive', async () => {
  jest.useFakeTimers()
  const tick = jest.fn(async () => processed)
  const driver = createAgentTaskScheduleDriver({ clock: { now: () => 1_000 }, scheduler: { tick },
    wakeups: { readRecoveryClaimIds: async () => [], readNextWakeAt: async () => 1_250 }, onError: jest.fn() })
  try {
    await driver.start(true)
    expect(jest.getTimerCount()).toBe(1)
    await driver.setForeground(false)
    expect(jest.getTimerCount()).toBe(0)
    jest.advanceTimersByTime(1_000)
    await settle()
    expect(tick).toHaveBeenCalledTimes(1)
  } finally { driver.stop(); jest.useRealTimers() }
})

test('deadline continuation keeps only the unobserved cohort instead of restarting old paused observations', async () => {
  const f = fixture()
  f.readRecoveryClaimIds.mockResolvedValue(['one', 'two'])
  f.tick.mockResolvedValueOnce({ ...processed, reconciled: 1, reconciledClaimIds: ['one'] })
    .mockResolvedValueOnce({ ...processed, reconciled: 1, reconciledClaimIds: ['two'] })
  f.readNextWakeAt.mockResolvedValueOnce(1_000).mockResolvedValue(null)
  await f.driver.start(true)
  expect(f.readNextWakeAt).toHaveBeenLastCalledWith({ now: 1_000, signal: expect.anything(), recoveryClaimIds: ['two'] })
  f.timers[0].callback()
  await f.driver.start(true)
  expect(f.readRecoveryClaimIds).toHaveBeenCalledTimes(1)
  expect(f.readNextWakeAt).toHaveBeenLastCalledWith({ now: 1_000, signal: expect.anything(), recoveryClaimIds: [] })
  expect(f.timers).toHaveLength(1)
  expect(f.driver.getSnapshot().phase).toBe('idle')
  f.driver.stop()
})

test('a conflicting observation keeps its recovery identity until durable settlement succeeds', async () => {
  const f = fixture()
  f.readRecoveryClaimIds.mockResolvedValue(['conflicting'])
  f.tick.mockResolvedValueOnce({ ...processed, conflicts: 1 })
    .mockResolvedValueOnce({ ...processed, reconciled: 1, reconciledClaimIds: ['conflicting'] })
  f.readNextWakeAt.mockResolvedValueOnce(1_000).mockResolvedValue(null)
  await f.driver.start(true)
  expect(f.readNextWakeAt).toHaveBeenLastCalledWith({ now: 1_000, signal: expect.anything(), recoveryClaimIds: ['conflicting'] })
  f.timers[0].callback()
  await f.driver.start(true)
  expect(f.readRecoveryClaimIds).toHaveBeenCalledTimes(1)
  expect(f.readNextWakeAt).toHaveBeenLastCalledWith({ now: 1_000, signal: expect.anything(), recoveryClaimIds: [] })
  expect(f.timers).toHaveLength(1)
  expect(f.driver.getSnapshot().phase).toBe('idle')
  f.driver.stop()
})

test('a replacement sees a genuine new-epoch failure even inside the old physical worker', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>(), error = new Error('New lifecycle failed')
  f.tick.mockReturnValueOnce(gate.promise).mockRejectedValueOnce(error)
  const old = f.driver.start(true)
  await settle()
  f.driver.stop()
  const replacement = f.driver.start(true)
  gate.resolve(processed)
  await expect(replacement).rejects.toBe(error)
  await expect(old).rejects.toBe(error)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'failed', error })
  expect(f.onError).not.toHaveBeenCalled()
  f.driver.stop()
})

test('a background lifecycle does not wait on an old worker when duplicate background events arrive', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>()
  f.tick.mockReturnValueOnce(gate.promise)
  const old = f.driver.start(true)
  await settle()
  await f.driver.setForeground(false)
  let returned = false
  const repeated = f.driver.setForeground(false).then(() => { returned = true })
  await settle()
  expect(returned).toBe(true)
  gate.resolve(processed)
  await Promise.all([old, repeated])
  f.driver.stop()
})

test.each([undefined, [''], [42], ['x'.repeat(513)], Array.from({ length: 101 }, (_, index) => `id-${index}`)])(
  'invalid recovery cohort %s fails without dropping it or creating a timer', async value => {
    const f = fixture()
    f.readRecoveryClaimIds.mockResolvedValue(value as readonly string[])
    await expect(f.driver.start(true)).rejects.toThrow('Invalid scheduled task recovery cohort')
    expect(f.tick).not.toHaveBeenCalled()
    expect(f.setTimer).not.toHaveBeenCalled()
    expect(f.driver.getSnapshot().phase).toBe('failed')
    f.driver.stop()
  },
)

test('stopAndWait keeps data cleanup behind an in-flight coordinator even when it ignores cancellation', async () => {
  const f = fixture(), gate = deferred<AgentTaskSchedulerTickResult>()
  f.tick.mockReturnValueOnce(gate.promise)
  const startup = f.driver.start(true)
  await settle()
  const signal = f.tick.mock.calls[0][0]?.signal
  const clearData = jest.fn(async () => undefined)
  const shutdown = f.driver.stopAndWait().then(clearData)
  await settle()
  expect(signal?.aborted).toBe(true)
  expect(f.driver.getSnapshot().phase).toBe('inactive')
  expect(clearData).not.toHaveBeenCalled()
  gate.resolve(processed)
  await Promise.all([startup, shutdown])
  expect(clearData).toHaveBeenCalledTimes(1)
  expect(f.tick).toHaveBeenCalledTimes(1)
  expect(f.readNextWakeAt).not.toHaveBeenCalled()
  expect(f.setTimer).not.toHaveBeenCalled()
})

test.each(['recovery', 'deadline'] as const)('stopAndWait also waits for a physical %s read', async stage => {
  const f = fixture(), recovery = deferred<readonly string[]>(), deadline = deferred<number | null>()
  if (stage === 'recovery') f.readRecoveryClaimIds.mockReturnValueOnce(recovery.promise)
  else f.readNextWakeAt.mockReturnValueOnce(deadline.promise)
  const startup = f.driver.start(true)
  await settle()
  let canClear = false
  const shutdown = f.driver.stopAndWait().then(() => { canClear = true })
  await settle()
  expect(canClear).toBe(false)
  expect(f.driver.getSnapshot().phase).toBe('inactive')
  recovery.resolve([])
  deadline.resolve(null)
  await Promise.all([startup, shutdown])
  expect(canClear).toBe(true)
  expect(f.tick).toHaveBeenCalledTimes(stage === 'recovery' ? 0 : 1)
  expect(f.setTimer).not.toHaveBeenCalled()
})

test('stopAndWait cancels an idle deadline before cleanup and ignores its later callback', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValueOnce(1_500)
  await f.driver.start(true)
  await expect(f.driver.stopAndWait()).resolves.toBeUndefined()
  expect(f.timers[0].cancel).toHaveBeenCalledTimes(1)
  f.timers[0].callback()
  await settle()
  expect(f.tick).toHaveBeenCalledTimes(1)
  expect(f.driver.getSnapshot()).toMatchObject({ phase: 'inactive', nextWakeAt: null })
})

test('stopAndWait before the startup microtask prevents all scheduling IO', async () => {
  const f = fixture()
  await expect(f.driver.stopAndWait()).resolves.toBeUndefined()
  const startup = f.driver.start(true)
  const shutdown = f.driver.stopAndWait()
  await Promise.all([startup, shutdown])
  expect(f.readRecoveryClaimIds).not.toHaveBeenCalled()
  expect(f.tick).not.toHaveBeenCalled()
  expect(f.setTimer).not.toHaveBeenCalled()
})

test('publishes current persisted coordinator results after startup and a deadline', async () => {
  const f = fixture()
  f.readNextWakeAt.mockResolvedValueOnce(1_500).mockResolvedValue(null)
  await f.driver.start(true)
  expect(f.onTick).toHaveBeenCalledWith(processed)
  f.timers[0].callback()
  await settle()
  expect(f.onTick).toHaveBeenCalledTimes(2)
  f.driver.stop()
})

test('does not publish a physical tick that finishes after backgrounding', async () => {
  const f = fixture(), pending = deferred<AgentTaskSchedulerTickResult>()
  f.tick.mockReturnValueOnce(pending.promise)
  const startup = f.driver.start(true)
  await settle()
  await f.driver.setForeground(false)
  pending.resolve(processed)
  await startup
  expect(f.onTick).not.toHaveBeenCalled()
  f.driver.stop()
})

test('a feedback callback that retires its owner cannot cause a late wakeup read', async () => {
  const f = fixture()
  f.onTick.mockImplementation(() => f.driver.stop())
  await f.driver.start(true)
  expect(f.onTick).toHaveBeenCalledTimes(1)
  expect(f.readNextWakeAt).not.toHaveBeenCalled()
})

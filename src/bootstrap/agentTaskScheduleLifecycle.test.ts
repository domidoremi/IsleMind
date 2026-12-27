import type { AgentTaskScheduleDriver } from '@/modules/tasks'
import { createAgentTaskScheduleLifecycle, type AgentTaskScheduleLifecycleState } from './agentTaskScheduleLifecycle'

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function settle() { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }

function fixture() {
  const driver: jest.Mocked<AgentTaskScheduleDriver> = {
    start: jest.fn(async (_foreground: boolean) => {}),
    setForeground: jest.fn(async (_foreground: boolean) => {}),
    refresh: jest.fn(async () => {}),
    notifyChange: jest.fn(),
    stop: jest.fn(),
    stopAndWait: jest.fn(async () => {}),
    isRecoveryPending: jest.fn((_claimId: string) => false),
    getSnapshot: jest.fn(() => ({ phase: 'inactive', nextWakeAt: null })),
  }
  const createDriver = jest.fn<Promise<AgentTaskScheduleDriver>, [AgentTaskScheduleLifecycleState]>(async () => driver)
  const onError = jest.fn()
  const lifecycle = createAgentTaskScheduleLifecycle({ createDriver, onError })
  return { lifecycle, driver, createDriver, onError }
}

test('foreground and durable-event updates cannot activate or initialize an inactive lifecycle', async () => {
  const f = fixture()
  await f.lifecycle.setForeground(true)
  await f.lifecycle.refresh()
  f.lifecycle.notifyChange()
  expect(f.lifecycle.isActive()).toBe(false)
  expect(f.lifecycle.isForeground()).toBe(false)
  expect(f.createDriver).not.toHaveBeenCalled()
  expect(f.driver.start).not.toHaveBeenCalled()
})

test('explicit owners reuse one lazily created driver across stop and start', async () => {
  const f = fixture()
  await f.lifecycle.start(true)
  expect(f.lifecycle.isActive()).toBe(true)
  expect(f.lifecycle.isForeground()).toBe(true)
  expect(f.createDriver).toHaveBeenCalledTimes(1)
  expect(f.createDriver.mock.calls[0][0].isActive()).toBe(true)
  f.lifecycle.stop()
  expect(f.lifecycle.isActive()).toBe(false)
  await f.lifecycle.start(false)
  expect(f.createDriver).toHaveBeenCalledTimes(1)
  expect(f.driver.start.mock.calls).toEqual([[true], [false]])
  expect(f.lifecycle.isForeground()).toBe(false)
})

test('late initialization after destruction stays unarmed and is reusable by a new owner', async () => {
  const f = fixture(), initialization = deferred<AgentTaskScheduleDriver>()
  f.createDriver.mockReturnValueOnce(initialization.promise)
  const starting = f.lifecycle.start(true)
  f.lifecycle.stop()
  initialization.resolve(f.driver)
  await starting
  expect(f.driver.start).not.toHaveBeenCalled()
  expect(f.lifecycle.isActive()).toBe(false)
  await f.lifecycle.start(true)
  expect(f.createDriver).toHaveBeenCalledTimes(1)
  expect(f.driver.start).toHaveBeenCalledTimes(1)
})

test('replacement owners share physical initialization but only the latest owner arms it', async () => {
  const f = fixture(), initialization = deferred<AgentTaskScheduleDriver>()
  f.createDriver.mockReturnValueOnce(initialization.promise)
  const oldStart = f.lifecycle.start(true)
  f.lifecycle.stop()
  const newStart = f.lifecycle.start(false)
  initialization.resolve(f.driver)
  await Promise.all([oldStart, newStart])
  expect(f.createDriver).toHaveBeenCalledTimes(1)
  expect(f.driver.start.mock.calls).toEqual([[false]])
  expect(f.lifecycle.isActive()).toBe(true)
})

test('foreground changes during initialization update intent without creating another driver', async () => {
  const f = fixture(), initialization = deferred<AgentTaskScheduleDriver>()
  f.createDriver.mockReturnValueOnce(initialization.promise)
  const starting = f.lifecycle.start(true)
  await f.lifecycle.setForeground(false)
  await f.lifecycle.refresh()
  expect(f.driver.setForeground).not.toHaveBeenCalled()
  expect(f.driver.refresh).not.toHaveBeenCalled()
  initialization.resolve(f.driver)
  await starting
  expect(f.driver.start.mock.calls).toEqual([[false]])
})

test.each(['initialization', 'first tick'])('visibility changes before driver creation cannot mask a %s failure', async stage => {
  const f = fixture(), initialization = deferred<AgentTaskScheduleDriver>()
  const failure = new Error('Synthetic startup failure')
  f.createDriver.mockReturnValueOnce(initialization.promise)
  const starting = f.lifecycle.start(true)
  await f.lifecycle.setForeground(false)
  await f.lifecycle.setForeground(true)
  if (stage === 'initialization') initialization.reject(failure)
  else {
    f.driver.start.mockRejectedValueOnce(failure)
    initialization.resolve(f.driver)
  }
  await expect(starting).rejects.toBe(failure)
  expect(f.lifecycle.shouldRetryStart()).toBe(true)
  expect(f.lifecycle.isActive()).toBe(false)
})

test.each(['async', 'sync'])('a %s initialization failure is fail-closed and only an explicit start retries', async (mode) => {
  const f = fixture(), error = new Error('synthetic initialization failed')
  if (mode === 'async') f.createDriver.mockRejectedValueOnce(error)
  else f.createDriver.mockImplementationOnce(() => { throw error })
  await expect(f.lifecycle.start(true)).rejects.toBe(error)
  expect(f.lifecycle.isActive()).toBe(false)
  expect(f.lifecycle.shouldRetryStart()).toBe(true)
  await f.lifecycle.setForeground(true)
  await f.lifecycle.refresh()
  expect(f.createDriver).toHaveBeenCalledTimes(1)
  await f.lifecycle.start(true)
  expect(f.createDriver).toHaveBeenCalledTimes(2)
  expect(f.lifecycle.shouldRetryStart()).toBe(false)
  expect(f.driver.start).toHaveBeenCalledTimes(1)
})

test('an old startup completion cannot deactivate the replacement owner', async () => {
  const f = fixture(), oldTick = deferred<void>()
  f.driver.start.mockReturnValueOnce(oldTick.promise)
  const oldStart = f.lifecycle.start(true)
  await settle()
  f.lifecycle.stop()
  await f.lifecycle.start(false)
  oldTick.reject(new Error('old physical tick failed'))
  await expect(oldStart).rejects.toThrow('old physical tick failed')
  expect(f.lifecycle.isActive()).toBe(true)
  expect(f.lifecycle.shouldRetryStart()).toBe(false)
  expect(f.lifecycle.isForeground()).toBe(false)
})

test('active foreground and event updates delegate to the existing driver only', async () => {
  const f = fixture()
  await f.lifecycle.start(true)
  f.lifecycle.notifyChange()
  expect(f.driver.notifyChange).toHaveBeenCalledTimes(1)
  await f.lifecycle.setForeground(false)
  f.lifecycle.notifyChange()
  await f.lifecycle.refresh()
  expect(f.driver.notifyChange).toHaveBeenCalledTimes(1)
  expect(f.driver.setForeground).toHaveBeenCalledWith(false)
  expect(f.driver.refresh).toHaveBeenCalledTimes(1)
  f.lifecycle.stop()
  await f.lifecycle.setForeground(true)
  f.lifecycle.notifyChange()
  await f.lifecycle.refresh()
  expect(f.driver.notifyChange).toHaveBeenCalledTimes(1)
  expect(f.driver.setForeground).toHaveBeenCalledTimes(1)
  expect(f.driver.refresh).toHaveBeenCalledTimes(1)
})

test('an inactive reset does not create a previously nonexistent driver', async () => {
  const f = fixture(), value = { cleared: true }, work = jest.fn(async () => value)
  expect(await f.lifecycle.withSuspended(work)).toBe(value)
  expect(work).toHaveBeenCalledTimes(1)
  expect(f.createDriver).not.toHaveBeenCalled()
  expect(f.driver.stopAndWait).not.toHaveBeenCalled()
  expect(f.lifecycle.isActive()).toBe(false)
})

test('reset gates admission synchronously and waits for the physical driver worker', async () => {
  const f = fixture(), tick = deferred<void>(), work = jest.fn(async () => 'cleared')
  await f.lifecycle.start(true)
  f.driver.stopAndWait.mockReturnValueOnce(tick.promise)
  const clearing = f.lifecycle.withSuspended(work)
  expect(f.lifecycle.isActive()).toBe(false)
  expect(f.lifecycle.isForeground()).toBe(false)
  expect(f.createDriver.mock.calls[0][0].isActive()).toBe(false)
  expect(f.driver.stopAndWait).toHaveBeenCalledTimes(1)
  await settle()
  expect(work).not.toHaveBeenCalled()
  tick.resolve(undefined)
  await expect(clearing).resolves.toBe('cleared')
  expect(f.driver.start.mock.calls).toEqual([[true], [true]])
})

test('reset drains an in-progress initialization before work and never starts it inside the scope', async () => {
  const f = fixture(), initialization = deferred<AgentTaskScheduleDriver>(), tick = deferred<void>()
  f.createDriver.mockReturnValueOnce(initialization.promise)
  f.driver.stopAndWait.mockReturnValueOnce(tick.promise)
  const starting = f.lifecycle.start(true)
  const work = jest.fn(async () => 'cleared')
  const clearing = f.lifecycle.withSuspended(work)
  await settle()
  expect(work).not.toHaveBeenCalled()
  expect(f.driver.stopAndWait).not.toHaveBeenCalled()
  initialization.resolve(f.driver)
  await starting
  await settle()
  expect(f.driver.start).not.toHaveBeenCalled()
  expect(f.driver.stopAndWait).toHaveBeenCalledTimes(1)
  expect(work).not.toHaveBeenCalled()
  tick.resolve(undefined)
  await clearing
  expect(f.driver.start).toHaveBeenCalledTimes(1)
})

test('reset waits for initialization even after its owner has already stopped', async () => {
  const f = fixture(), initialization = deferred<AgentTaskScheduleDriver>(), work = jest.fn(async () => {})
  f.createDriver.mockReturnValueOnce(initialization.promise)
  const starting = f.lifecycle.start(true)
  f.lifecycle.stop()
  const clearing = f.lifecycle.withSuspended(work)
  await settle()
  expect(work).not.toHaveBeenCalled()
  initialization.resolve(f.driver)
  await Promise.all([starting, clearing])
  expect(work).toHaveBeenCalledTimes(1)
  expect(f.driver.start).not.toHaveBeenCalled()
})

test('a driver drain failure skips reset and remains stopped until an explicit new start', async () => {
  const f = fixture(), error = new Error('physical tick failed'), work = jest.fn(async () => {})
  await f.lifecycle.start(true)
  f.driver.stopAndWait.mockRejectedValueOnce(error)
  await expect(f.lifecycle.withSuspended(work)).rejects.toBe(error)
  expect(work).not.toHaveBeenCalled()
  expect(f.lifecycle.isActive()).toBe(false)
  await f.lifecycle.setForeground(true)
  await f.lifecycle.refresh()
  expect(f.driver.start).toHaveBeenCalledTimes(1)
  await f.lifecycle.start(true)
  expect(f.driver.start).toHaveBeenCalledTimes(2)
})

test('a failed initialization drain still waits for admitted physical writes before releasing', async () => {
  const f = fixture(), initialization = deferred<AgentTaskScheduleDriver>(), write = deferred<string>()
  const error = new Error('initialization failed'), work = jest.fn(async () => {})
  f.createDriver.mockReturnValueOnce(initialization.promise)
  const starting = f.lifecycle.start(true)
  const startFailure = expect(starting).rejects.toBe(error)
  const mutation = f.lifecycle.trackMutation(() => write.promise)
  const clearing = f.lifecycle.withSuspended(work)
  let finished = false
  const clearFailure = expect(clearing).rejects.toBe(error).then(() => { finished = true })
  initialization.reject(error)
  await startFailure
  await settle()
  expect(finished).toBe(false)
  expect(work).not.toHaveBeenCalled()
  write.resolve('saved')
  await Promise.all([mutation, clearFailure])
  expect(f.lifecycle.isActive()).toBe(false)
})

test('mutation admission is registered at call time and its full promise delays reset', async () => {
  const f = fixture(), write = deferred<string>(), work = jest.fn(async () => 'cleared')
  const mutation = f.lifecycle.trackMutation(() => write.promise)
  const clearing = f.lifecycle.withSuspended(work)
  await settle()
  expect(work).not.toHaveBeenCalled()
  write.resolve('saved')
  await expect(mutation).resolves.toBe('saved')
  await expect(clearing).resolves.toBe('cleared')
  expect(f.createDriver).not.toHaveBeenCalled()
})

test('failed admitted writes retain their original errors but do not prevent clear after settlement', async () => {
  const f = fixture(), first = deferred<void>(), second = deferred<void>()
  const error = new Error('physical write failed'), work = jest.fn(async () => 'cleared')
  const firstMutation = f.lifecycle.trackMutation(() => first.promise)
  const secondMutation = f.lifecycle.trackMutation(() => second.promise)
  const mutationFailure = expect(firstMutation).rejects.toBe(error)
  const clearing = f.lifecycle.withSuspended(work)
  first.reject(error)
  await mutationFailure
  await settle()
  expect(work).not.toHaveBeenCalled()
  second.resolve(undefined)
  await secondMutation
  await expect(clearing).resolves.toBe('cleared')
  await expect(f.lifecycle.trackMutation(async () => 'next write')).resolves.toBe('next write')
})

test('synchronously failed mutation work is tracked and rejected to its caller without blocking clear', async () => {
  const f = fixture(), error = new Error('synchronous write failed')
  const mutation = f.lifecycle.trackMutation(() => { throw error })
  const clearing = f.lifecycle.withSuspended(async () => 'cleared')
  await expect(mutation).rejects.toBe(error)
  await expect(clearing).resolves.toBe('cleared')
})

test('new mutation work is rejected both during drain and during reset work', async () => {
  const f = fixture(), tick = deferred<void>(), reset = deferred<void>(), write = jest.fn(async () => {})
  await f.lifecycle.start(true)
  f.driver.stopAndWait.mockReturnValueOnce(tick.promise)
  const clearing = f.lifecycle.withSuspended(() => reset.promise)
  await expect(f.lifecycle.trackMutation(write)).rejects.toThrow('agent_task_schedule_mutation_suspended')
  tick.resolve(undefined)
  await settle()
  await expect(f.lifecycle.trackMutation(write)).rejects.toThrow('agent_task_schedule_mutation_suspended')
  expect(write).not.toHaveBeenCalled()
  reset.resolve(undefined)
  await clearing
  await f.lifecycle.trackMutation(write)
  expect(write).toHaveBeenCalledTimes(1)
})

test('overlapping and nested suspended work rejects without altering the current scope', async () => {
  const f = fixture(), reset = deferred<void>(), overlap = jest.fn(async () => {})
  const clearing = f.lifecycle.withSuspended(() => reset.promise)
  await expect(f.lifecycle.withSuspended(overlap)).rejects.toThrow('agent_task_schedule_suspension_in_progress')
  expect(overlap).not.toHaveBeenCalled()
  reset.resolve(undefined)
  await clearing
  await f.lifecycle.withSuspended(async () => {
    await expect(f.lifecycle.withSuspended(overlap)).rejects.toThrow('agent_task_schedule_suspension_in_progress')
  })
  await f.lifecycle.withSuspended(overlap)
  expect(overlap).toHaveBeenCalledTimes(1)
})

test('start, background changes, and durable events inside reset only update the latest intent', async () => {
  const f = fixture(), reset = deferred<void>()
  await f.lifecycle.start(true)
  const clearing = f.lifecycle.withSuspended(() => reset.promise)
  await settle()
  await f.lifecycle.start(true)
  await f.lifecycle.setForeground(false)
  await f.lifecycle.refresh()
  expect(f.driver.start).toHaveBeenCalledTimes(1)
  expect(f.driver.setForeground).not.toHaveBeenCalled()
  expect(f.driver.refresh).not.toHaveBeenCalled()
  reset.resolve(undefined)
  await clearing
  expect(f.driver.start.mock.calls).toEqual([[true], [false]])
  expect(f.lifecycle.isActive()).toBe(true)
  expect(f.lifecycle.isForeground()).toBe(false)
})

test('an explicit start inside an inactive reset creates a driver only after successful release', async () => {
  const f = fixture(), reset = deferred<void>()
  const clearing = f.lifecycle.withSuspended(() => reset.promise)
  await f.lifecycle.start(false)
  await f.lifecycle.start(true)
  await f.lifecycle.refresh()
  expect(f.createDriver).not.toHaveBeenCalled()
  reset.resolve(undefined)
  await clearing
  expect(f.createDriver).toHaveBeenCalledTimes(1)
  expect(f.driver.start.mock.calls).toEqual([[true]])
})

test('destruction while reset work is pending prevents its release from reviving the old owner', async () => {
  const f = fixture(), reset = deferred<void>()
  await f.lifecycle.start(true)
  const clearing = f.lifecycle.withSuspended(() => reset.promise)
  await settle()
  f.lifecycle.stop()
  reset.resolve(undefined)
  await clearing
  expect(f.driver.start).toHaveBeenCalledTimes(1)
  expect(f.lifecycle.isActive()).toBe(false)
})

test('a stop and replacement start during reset re-arms only the replacement intent', async () => {
  const f = fixture(), reset = deferred<void>()
  await f.lifecycle.start(true)
  const clearing = f.lifecycle.withSuspended(() => reset.promise)
  f.lifecycle.stop()
  await f.lifecycle.start(false)
  reset.resolve(undefined)
  await clearing
  expect(f.driver.start.mock.calls).toEqual([[true], [false]])
})

test('a reset work failure preserves the error and invalidates even an in-scope replacement start', async () => {
  const f = fixture(), reset = deferred<void>(), error = new Error('reset failed')
  await f.lifecycle.start(true)
  const clearing = f.lifecycle.withSuspended(() => reset.promise)
  const failure = expect(clearing).rejects.toBe(error)
  await f.lifecycle.start(false)
  reset.reject(error)
  await failure
  expect(f.lifecycle.isActive()).toBe(false)
  expect(f.lifecycle.shouldRetryStart()).toBe(false)
  await f.lifecycle.setForeground(true)
  await f.lifecycle.refresh()
  expect(f.driver.start).toHaveBeenCalledTimes(1)
  expect(f.onError).not.toHaveBeenCalled()
  await f.lifecycle.start(true)
  expect(f.driver.start).toHaveBeenCalledTimes(2)
})

test('a successful retry honors the latest foreground intent only after all reset work succeeds', async () => {
  const f = fixture(), failure = new Error('partial clear')
  await f.lifecycle.start(true)
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(f.lifecycle.withSuspended(async () => { throw failure })).rejects.toBe(failure)
    await f.lifecycle.setForeground(true)
    await f.lifecycle.refresh()
    expect(f.lifecycle.hasFailedReset()).toBe(true)
    expect(f.driver.start).toHaveBeenCalledTimes(1)
  }
  await f.lifecycle.withSuspended(async () => {
    await f.lifecycle.setForeground(false)
    expect(f.lifecycle.isActive()).toBe(false)
    expect(f.lifecycle.hasFailedReset()).toBe(true)
  })
  expect(f.lifecycle.isActive()).toBe(true)
  expect(f.lifecycle.isForeground()).toBe(false)
  expect(f.driver.start.mock.calls).toEqual([[true], [false]])
})

test.each(['absent', 'stopped'] as const)('a successful reset retry cannot revive an %s owner', async ownership => {
  const f = fixture(), failure = new Error('partial clear')
  if (ownership === 'stopped') await f.lifecycle.start(true)
  await expect(f.lifecycle.withSuspended(async () => {
    if (ownership === 'stopped') f.lifecycle.stop()
    throw failure
  })).rejects.toBe(failure)
  await f.lifecycle.withSuspended(async () => {})
  await f.lifecycle.setForeground(true)
  expect(f.lifecycle.hasFailedReset()).toBe(false)
  expect(f.lifecycle.isActive()).toBe(false)
  expect(f.driver.start).toHaveBeenCalledTimes(ownership === 'stopped' ? 1 : 0)
})

test('synchronous reset errors release the mutation gate and remain fail-closed', async () => {
  const f = fixture(), error = new Error('reset threw')
  await f.lifecycle.start(true)
  await expect(f.lifecycle.withSuspended(() => { throw error })).rejects.toBe(error)
  await expect(f.lifecycle.trackMutation(async () => 'saved')).resolves.toBe('saved')
  expect(f.lifecycle.isActive()).toBe(false)
})

test('re-arm failure is reported separately and cannot replace the successful reset result', async () => {
  const f = fixture(), error = new Error('re-arm failed'), value = { cleared: true }
  await f.lifecycle.start(true)
  f.driver.start.mockRejectedValueOnce(error)
  await expect(f.lifecycle.withSuspended(async () => value)).resolves.toBe(value)
  expect(f.onError).toHaveBeenCalledWith(error)
  expect(f.lifecycle.isActive()).toBe(false)
  await f.lifecycle.setForeground(true)
  await f.lifecycle.refresh()
  expect(f.driver.start).toHaveBeenCalledTimes(2)
  await f.lifecycle.start(true)
  expect(f.driver.start).toHaveBeenCalledTimes(3)
})

test.each(['during', 'after'])('a foreground return %s a failed clear waits for success and honors later backgrounding', async when => {
  const f = fixture()
  f.driver.start.mockRejectedValueOnce(new Error('initial read failed'))
  await expect(f.lifecycle.start(true)).rejects.toThrow('initial read failed')
  const returnToForeground = async () => {
    await f.lifecycle.setForeground(false)
    await f.lifecycle.setForeground(true)
  }
  await expect(f.lifecycle.withSuspended(async () => {
    if (when === 'during') await returnToForeground()
    throw new Error('clear failed')
  })).rejects.toThrow('clear failed')
  if (when === 'after') await returnToForeground()
  await f.lifecycle.refresh()
  expect(f.lifecycle.isActive()).toBe(false)
  expect(f.driver.start.mock.calls).toEqual([[true]])
  expect(f.driver.refresh).not.toHaveBeenCalled()
  await f.lifecycle.setForeground(false)
  await f.lifecycle.withSuspended(async () => {})
  expect(f.driver.start.mock.calls).toEqual([[true], [false]])
  expect(f.lifecycle.isForeground()).toBe(false)
})

test.each(['duplicate', 'stopped'] as const)('a %s foreground request cannot restart a failed owner after clear', async mode => {
  const f = fixture()
  f.createDriver.mockRejectedValueOnce(new Error('initialization failed'))
  await expect(f.lifecycle.start(true)).rejects.toThrow('initialization failed')
  await f.lifecycle.withSuspended(async () => {
    if (mode === 'stopped') await f.lifecycle.setForeground(false)
    await f.lifecycle.setForeground(true)
    if (mode === 'stopped') f.lifecycle.stop()
  })
  expect(f.lifecycle.shouldRetryStart()).toBe(mode === 'duplicate')
  expect(f.createDriver).toHaveBeenCalledTimes(1)
  expect(f.driver.start).not.toHaveBeenCalled()
})

test('a pending retry cannot re-arm during reset or survive a failed clear or explicit stop', async () => {
  const f = fixture(), reset = deferred<void>()
  f.driver.start.mockRejectedValueOnce(new Error('initial read failed'))
  await expect(f.lifecycle.start(true)).rejects.toThrow('initial read failed')
  expect(f.lifecycle.shouldRetryStart()).toBe(true)
  const clearing = f.lifecycle.withSuspended(() => reset.promise)
  expect(f.lifecycle.shouldRetryStart()).toBe(false)
  reset.reject(new Error('clear failed'))
  await expect(clearing).rejects.toThrow('clear failed')
  expect(f.lifecycle.shouldRetryStart()).toBe(false)
  await f.lifecycle.start(true)
  f.driver.start.mockRejectedValueOnce(new Error('release read failed'))
  await f.lifecycle.withSuspended(async () => 'cleared')
  expect(f.lifecycle.shouldRetryStart()).toBe(true)
  f.lifecycle.stop()
  expect(f.lifecycle.shouldRetryStart()).toBe(false)
})

test('a release-time initialization failure is reported without replacing the reset result', async () => {
  const f = fixture(), error = new Error('release initialization failed')
  f.createDriver.mockRejectedValueOnce(error)
  await expect(f.lifecycle.withSuspended(async () => {
    await f.lifecycle.start(true)
    return 'cleared'
  })).resolves.toBe('cleared')
  expect(f.onError).toHaveBeenCalledWith(error)
  expect(f.lifecycle.isActive()).toBe(false)
  await f.lifecycle.start(true)
  expect(f.createDriver).toHaveBeenCalledTimes(2)
})

test('a throwing diagnostics observer cannot replace a reset result or reset error', async () => {
  const f = fixture(), rearmError = new Error('re-arm failed'), resetError = new Error('reset failed')
  await f.lifecycle.start(true)
  f.driver.start.mockRejectedValueOnce(rearmError)
  f.onError.mockImplementation(() => { throw new Error('diagnostics failed') })
  await expect(f.lifecycle.withSuspended(async () => 'cleared')).resolves.toBe('cleared')
  await f.lifecycle.start(true)
  await expect(f.lifecycle.withSuspended(async () => { throw resetError })).rejects.toBe(resetError)
})

test('a replacement owner during release-time initialization defeats the stale release arm', async () => {
  const f = fixture(), initialization = deferred<AgentTaskScheduleDriver>()
  f.createDriver.mockReturnValueOnce(initialization.promise)
  const clearing = f.lifecycle.withSuspended(async () => {
    await f.lifecycle.start(true)
    return 'cleared'
  })
  await settle()
  expect(f.createDriver).toHaveBeenCalledTimes(1)
  f.lifecycle.stop()
  const replacement = f.lifecycle.start(false)
  initialization.resolve(f.driver)
  await expect(clearing).resolves.toBe('cleared')
  await replacement
  expect(f.driver.start.mock.calls).toEqual([[false]])
})

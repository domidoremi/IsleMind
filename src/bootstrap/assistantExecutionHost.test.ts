import { asAssistantRunId } from '@/core'
import { createExecutionResources } from '@/modules/tasks'
import type { RunSnapshot } from '@/modules/assistant-runtime'
import { createExpoAndroidAgentExecutionPort } from '@/platform/native/androidAgentExecution'
import type { AndroidAgentExecutionControl, AndroidAgentMemoryPressure, AndroidAgentExecutionLease, AndroidAgentExecutionNativeModule, AndroidAgentExecutionPort, AndroidAgentExecutionState } from '@/platform/native/androidAgentExecution'
import { createAssistantExecutionHost } from './assistantExecutionHost'

function nativeState(overrides: Partial<AndroidAgentExecutionState> = {}): AndroidAgentExecutionState {
  return { available: true, reason: 'ready', androidApiLevel: 37, elapsedRealtimeMs: 1_000,
    leaseTtlMs: 15_000, renewIntervalMs: 5_000, foregroundServiceRunning: false,
    wakeLockHeld: false, runningCriticalCallbacksReliable: false,
    leases: [], controls: [], lastControlSequence: 0,
    pressure: { sequence: 0, level: 'normal', source: 'initial', androidTrimLevel: 0,
      cacheTrimOnly: false, observedAtElapsedMs: 0 }, ...overrides }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

function fixture(initialState = nativeState({ available: false, reason: 'unavailable' })) {
  let control: (event: AndroidAgentExecutionControl) => void = () => undefined
  let pressure: (event: AndroidAgentMemoryPressure) => void = () => undefined
  const acquire = jest.fn(async ({ runId, generation }) => ({ ok: true, reason: 'acquired' as const,
    lease: { runId, generation, startId: 1, leaseToken: 'token', expiresAtElapsedMs: 15_000 } }))
  const renew = jest.fn(async (lease: AndroidAgentExecutionLease) => ({ ok: true, reason: 'renewed' as const, lease: { ...lease } }))
  const release = jest.fn(async () => ({ ok: true, reason: 'released' as const }))
  const getState = jest.fn(async (): Promise<AndroidAgentExecutionState> => initialState)
  const port = { isAvailable: () => true, getState, acquire, renew, release,
    subscribeControl: (listener: typeof control) => { control = listener; return () => undefined },
    subscribeMemoryPressure: (listener: typeof pressure) => { pressure = listener; return () => undefined },
  } as unknown as AndroidAgentExecutionPort
  const pause = jest.fn(async () => undefined)
  const trimCaches = jest.fn()
  const resources = createExecutionResources()
  const host = createAssistantExecutionHost({ port, resources, pause, trimCaches })
  host.start()
  const snapshot = (id: string, status: RunSnapshot['status'] = 'running'): RunSnapshot => ({ id: asAssistantRunId(id), status, sequence: 1,
    waiting: status === 'paused' || status === 'awaiting-confirmation', pendingSteeringCount: 0 })
  const invocations = new Map<string, () => void>()
  const persisted = async (value: RunSnapshot) => {
    if (value.status === 'running' && !invocations.has(value.id)) {
      invocations.set(value.id, host.executionStarted({ runId: value.id, rootRunId: value.id }))
    }
    await host.persisted(value)
    if (value.status !== 'running') { invocations.get(value.id)?.(); invocations.delete(value.id) }
  }
  let pressureSequence = initialState.pressure.sequence
  return { host, pause, resources, acquire, renew, release, getState, trimCaches, snapshot, persisted,
    control: (event: AndroidAgentExecutionControl) => control(event),
    pressure: (event: Partial<AndroidAgentMemoryPressure>) => pressure({ ...nativeState().pressure,
      sequence: ++pressureSequence, source: 'trim_memory', ...event }) }
}
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

test('startup reconciles critical native pressure even when no new event is emitted', async () => {
  const f = fixture(nativeState({ pressure: { sequence: 1, level: 'critical', source: 'low_memory',
    androidTrimLevel: 0, cacheTrimOnly: false, observedAtElapsedMs: 500 } }))
  await jest.advanceTimersByTimeAsync(0)
  expect(f.getState).toHaveBeenCalledTimes(1)
  expect(() => f.host.assertAdmission('not-created')).toThrow('memory_pressure')
  expect(f.trimCaches).toHaveBeenCalledWith(true)
  expect(f.acquire).not.toHaveBeenCalled()
  f.host.stop()
})

test('foreground reconciliation applies native stops missed by the event subscription', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('missed-stop'))
  await f.host.enableBackground(asAssistantRunId('missed-stop'), true)
  const lease = (await f.acquire.mock.results[0].value).lease
  f.host.setVisible(false)
  f.getState.mockResolvedValueOnce(nativeState({ controls: [{ ...lease, sequence: 1,
    kind: 'expired', observedAtElapsedMs: 900 }], lastControlSequence: 1 }))
  f.host.setVisible(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.pause).toHaveBeenCalledWith('missed-stop', 'execution_lease_lost')
  expect(() => f.host.assertAdmission('missed-stop')).toThrow('execution_lease_lost')
  expect(f.release).toHaveBeenCalledWith(lease, 'shutdown')
  f.host.stop()
})

test('foreground reconciliation fences a missing lease after bounded native stop history has expired', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('missing-lease'))
  await f.host.enableBackground(asAssistantRunId('missing-lease'), true)
  f.host.setVisible(false)
  f.getState.mockResolvedValueOnce(nativeState())
  f.host.setVisible(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.pause).toHaveBeenCalledWith('missing-lease', 'execution_lease_lost')
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(jest.getTimerCount()).toBe(0)
  f.host.stop()
})

test('reconciles a still-valid native lease without reacquiring or automatically resuming the run', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('valid-lease'))
  await f.host.enableBackground(asAssistantRunId('valid-lease'), true)
  const lease = (await f.acquire.mock.results[0].value).lease
  f.host.setVisible(false)
  f.getState.mockResolvedValueOnce(nativeState({ leases: [lease], controls: [{ ...lease,
    leaseToken: 'another-native-generation', sequence: 1, kind: 'expired', observedAtElapsedMs: 900 }],
    lastControlSequence: 1, foregroundServiceRunning: true, wakeLockHeld: true }))
  f.host.setVisible(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.pause).not.toHaveBeenCalled()
  expect(f.acquire).toHaveBeenCalledTimes(1)
  expect(f.release).not.toHaveBeenCalled()
  expect(() => f.host.assertAdmission('valid-lease')).not.toThrow()
  f.host.stop()
})

test('a delayed native state read cannot revoke a replacement lease generation', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('replacement'))
  await f.host.enableBackground(asAssistantRunId('replacement'), true)
  const oldLease = (await f.acquire.mock.results[0].value).lease
  const read = deferred<AndroidAgentExecutionState>()
  f.host.setVisible(false)
  f.getState.mockImplementationOnce(() => read.promise)
  f.host.setVisible(true)
  await f.host.enableBackground(asAssistantRunId('replacement'), false)
  await f.host.enableBackground(asAssistantRunId('replacement'), true)
  read.resolve(nativeState({ controls: [{ ...oldLease, sequence: 1, kind: 'expired',
    observedAtElapsedMs: 900 }], lastControlSequence: 1 }))
  await jest.advanceTimersByTimeAsync(0)
  expect(f.pause).not.toHaveBeenCalled()
  expect(f.acquire).toHaveBeenCalledTimes(2)
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(() => f.host.assertAdmission('replacement')).not.toThrow()
  f.host.stop()
})

test('a same-identity renewal reply cannot hide a native stop discovered during foreground recovery', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('renewed-stop'))
  await f.host.enableBackground(asAssistantRunId('renewed-stop'), true)
  const lease = (await f.acquire.mock.results[0].value).lease
  const renewal = deferred<Awaited<ReturnType<typeof f.renew>>>()
  f.renew.mockImplementationOnce(() => renewal.promise)
  f.host.setVisible(false)
  await jest.advanceTimersByTimeAsync(5_000)
  const read = deferred<AndroidAgentExecutionState>()
  f.getState.mockImplementationOnce(() => read.promise)
  f.host.setVisible(true)
  renewal.resolve({ ok: true, reason: 'renewed', lease: { ...lease, expiresAtElapsedMs: 20_000 } })
  await jest.advanceTimersByTimeAsync(0)
  read.resolve(nativeState({ elapsedRealtimeMs: 6_000, controls: [{ ...lease, sequence: 1,
    kind: 'stop_requested', observedAtElapsedMs: 5_900 }], lastControlSequence: 1 }))
  await jest.advanceTimersByTimeAsync(0)
  expect(f.pause).toHaveBeenCalledWith('renewed-stop', 'execution_lease_lost')
  expect(() => f.host.assertAdmission('renewed-stop')).toThrow('execution_lease_lost')
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(jest.getTimerCount()).toBe(0)
  f.host.stop()
})

test('a read completed after host shutdown cannot apply pressure or create new polling', async () => {
  const f = fixture()
  await jest.advanceTimersByTimeAsync(0)
  const read = deferred<AndroidAgentExecutionState>()
  f.getState.mockImplementationOnce(() => read.promise)
  f.host.setVisible(false); f.host.setVisible(true)
  f.host.stop()
  read.resolve(nativeState({ pressure: { sequence: 1, level: 'critical', source: 'low_memory',
    androidTrimLevel: 0, cacheTrimOnly: false, observedAtElapsedMs: 500 } }))
  await jest.advanceTimersByTimeAsync(0)
  expect(f.trimCaches).not.toHaveBeenCalled()
  expect(() => f.resources.assertAdmission()).not.toThrow()
  expect(f.getState).toHaveBeenCalledTimes(2)
  expect(jest.getTimerCount()).toBe(0)
})

test('newer live pressure observations outrank a delayed snapshot without clearing a pressure latch', async () => {
  const f = fixture()
  await jest.advanceTimersByTimeAsync(0)
  const read = deferred<AndroidAgentExecutionState>()
  f.getState.mockImplementationOnce(() => read.promise)
  f.host.setVisible(false); f.host.setVisible(true)
  f.pressure({ sequence: 2, level: 'normal', cacheTrimOnly: true })
  read.resolve(nativeState({ pressure: { sequence: 1, level: 'critical', source: 'low_memory',
    androidTrimLevel: 0, cacheTrimOnly: false, observedAtElapsedMs: 500 } }))
  await jest.advanceTimersByTimeAsync(0)
  expect(() => f.resources.assertAdmission()).not.toThrow()
  expect(f.trimCaches).not.toHaveBeenCalledWith(true)
  f.pressure({ sequence: 3, level: 'critical', cacheTrimOnly: false })
  f.getState.mockResolvedValueOnce(nativeState({ pressure: { ...nativeState().pressure, sequence: 4 } }))
  f.host.setVisible(false); f.host.setVisible(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(() => f.resources.assertAdmission()).toThrow('memory_pressure')
  f.host.stop()
})

test('an explicit retry is not fenced again by the same acknowledged pressure snapshot', async () => {
  const f = fixture(nativeState({ pressure: { sequence: 1, level: 'critical', source: 'low_memory',
    androidTrimLevel: 0, cacheTrimOnly: false, observedAtElapsedMs: 500 } }))
  await jest.advanceTimersByTimeAsync(0)
  expect(() => f.resources.assertAdmission()).toThrow('memory_pressure')
  f.host.prepareUserResume()
  f.host.setVisible(false); f.host.setVisible(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(() => f.resources.assertAdmission()).not.toThrow()
  expect(f.trimCaches).toHaveBeenCalledTimes(1)
  expect(f.acquire).not.toHaveBeenCalled()
  f.host.stop()
})

test('coalesces repeated foreground checks while a native state read is outstanding', async () => {
  const f = fixture()
  await jest.advanceTimersByTimeAsync(0)
  const read = deferred<AndroidAgentExecutionState>()
  f.getState.mockImplementationOnce(() => read.promise)
  for (let index = 0; index < 5; index++) { f.host.setVisible(false); f.host.setVisible(true) }
  expect(f.getState).toHaveBeenCalledTimes(2)
  read.resolve(nativeState())
  await jest.advanceTimersByTimeAsync(0)
  expect(f.getState).toHaveBeenCalledTimes(3)
  expect(jest.getTimerCount()).toBe(0)
  f.host.stop()
})

test('a failed native read does not invent a stop or schedule a retry loop', async () => {
  const f = fixture()
  await jest.advanceTimersByTimeAsync(0)
  f.getState.mockRejectedValueOnce(new Error('Bridge unavailable'))
  f.host.setVisible(false); f.host.setVisible(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.pause).not.toHaveBeenCalled()
  expect(f.trimCaches).not.toHaveBeenCalled()
  expect(f.getState).toHaveBeenCalledTimes(2)
  expect(jest.getTimerCount()).toBe(0)
  f.host.stop()
})

test('publishes only aggregate invocation activity, including delegated children and terminal cleanup', async () => {
  const f = fixture()
  const listener = jest.fn()
  const unsubscribe = f.host.subscribeActivity(listener)
  const root = asAssistantRunId('activity-root')
  const first = f.host.executionStarted({ runId: root, rootRunId: root })
  const second = f.host.executionStarted({ runId: asAssistantRunId('child'), rootRunId: root })
  expect(f.host.isBusy()).toBe(true)
  expect(listener.mock.calls).toEqual([[true]])
  await f.host.persisted(f.snapshot(root, 'succeeded'))
  expect(f.host.isBusy()).toBe(true)
  first(); first()
  expect(listener.mock.calls).toEqual([[true]])
  second()
  expect(f.host.isBusy()).toBe(false)
  expect(listener.mock.calls).toEqual([[true], [false]])
  unsubscribe()
  const third = f.host.executionStarted({ runId: root, rootRunId: root })
  third()
  expect(listener).toHaveBeenCalledTimes(2)
  f.host.stop()
})

test('signals Agent status changes and last-scope gaps without polling checkpoints or unrelated work', async () => {
  const f = fixture(), changed = jest.fn()
  const root = asAssistantRunId('unconfirmed'), other = asAssistantRunId('other')
  const snapshot = { ...f.snapshot(root), agentId: 'agent' }
  f.host.subscribeAgentStatus(() => { throw new Error('Broken observer') })
  const unsubscribe = f.host.subscribeAgentStatus(changed)
  const busy = f.host.executionStarted({ runId: other, rootRunId: other })
  const finish = f.host.executionStarted({ runId: root, rootRunId: root })
  const child = f.host.executionStarted({ runId: asAssistantRunId('child'), rootRunId: root })
  await f.host.persisted(snapshot)
  expect(changed.mock.calls).toEqual([[root, 'persisted']])
  changed.mockClear()
  await f.host.persisted({ ...snapshot, sequence: 2 })
  finish()
  expect(f.host.hasUnconfirmedExecution(root)).toBe(false)
  expect(f.host.hasUnconfirmedExecution(root, 'running')).toBe(false) // The child still owns a scope.
  expect(changed).not.toHaveBeenCalled()
  child(); child()
  expect(f.host.isBusy()).toBe(true)
  expect(f.host.hasUnconfirmedExecution(root)).toBe(true)
  expect(f.host.hasUnconfirmedExecution(other)).toBe(false)
  expect(changed.mock.calls).toEqual([[root, 'check']])
  await f.host.persisted({ ...snapshot, status: 'paused', waiting: true })
  expect(f.host.hasUnconfirmedExecution(root, 'running')).toBe(true)
  expect(f.host.hasUnconfirmedExecution(root)).toBe(false)
  expect(() => f.host.prepareUserResume(root)).not.toThrow() // The observation grants no execution authority.
  expect(changed.mock.calls).toEqual([[root, 'check'], [root, 'persisted']])
  changed.mockClear()
  const completed = f.host.executionStarted({ runId: root, rootRunId: root })
  await f.host.persisted({ ...snapshot, status: 'succeeded' })
  completed()
  expect(f.host.hasUnconfirmedExecution(root, 'running')).toBe(false) // Stale read after terminal cleanup.
  await f.host.persisted(f.snapshot(other))
  busy()
  expect(changed).toHaveBeenCalledTimes(1)
  unsubscribe()
  const queued = f.host.executionStarted({ runId: root, rootRunId: root })
  await f.host.persisted({ ...snapshot, status: 'queued' })
  queued()
  expect(f.host.hasUnconfirmedExecution(root)).toBe(true)
  expect(changed).toHaveBeenCalledTimes(1)
  f.host.stop()
})

test('announces a newly persisted stop once for a root Agent without treating ordinary checkpoints as changes', async () => {
  const f = fixture(), changed = jest.fn()
  const root = { ...f.snapshot('waiting-root', 'paused'), agentId: 'agent' }
  const unsubscribe = f.host.subscribeAgentStatus(changed)
  try {
    await f.host.persisted(root)
    changed.mockClear()
    const request = { ...root, sequence: 2, cancellationRequested: true as const }
    await f.host.persisted(request)
    await f.host.persisted({ ...request, sequence: 3 })
    await f.host.persisted({ ...request, id: asAssistantRunId('child'), parentRunId: root.id })
    await f.host.persisted({ ...request, id: asAssistantRunId('chat'), agentId: undefined })
    expect(changed.mock.calls).toEqual([[root.id, 'persisted']])
    expect(f.host.hasUnconfirmedExecution(root.id)).toBe(false)
    expect(f.acquire).not.toHaveBeenCalled()
    expect(f.pause).not.toHaveBeenCalled()
  } finally { unsubscribe(); f.host.stop() }
})

test('does not let a broken activity observer interrupt execution scopes', () => {
  const f = fixture()
  f.host.subscribeActivity(() => { throw new Error('Broken UI observer') })
  const id = asAssistantRunId('observer')
  const finish = f.host.executionStarted({ runId: id, rootRunId: id })
  expect(f.host.isBusy()).toBe(true)
  expect(() => finish()).not.toThrow()
  expect(f.host.isBusy()).toBe(false)
  f.host.stop()
})

test('an owned system picker waits without background authority and gates the next dispatch until visible', async () => {
  const f = fixture(); const id = asAssistantRunId('picker')
  await f.persisted(f.snapshot(id))
  await f.persisted(f.snapshot('other'))
  let finish!: (value: string) => void
  const result = f.host.withSystemPicker(id, new AbortController().signal,
    () => new Promise<string>(resolve => { finish = resolve }))
  f.host.setVisible(false)
  expect(f.pause.mock.calls).toEqual([['other', 'background_disabled']])
  expect(f.acquire).not.toHaveBeenCalled()
  expect(() => f.host.assertAdmission(id)).toThrow()
  expect(() => f.host.executionStarted({ runId: asAssistantRunId('child'), rootRunId: id })).toThrow()
  let settled = false
  void result.then(() => { settled = true })
  finish('selected'); await Promise.resolve(); await Promise.resolve()
  expect(settled).toBe(false)
  f.host.setVisible(true)
  expect(await result).toBe('selected')
  expect(f.host.backgroundEnabled(id)).toBe(false)
  expect(() => f.host.assertAdmission(id)).not.toThrow()
  f.host.setVisible(false)
  expect(f.pause).toHaveBeenCalledWith(id, 'background_disabled')
  f.host.stop()
})

test('late picker completion after cancellation never restores dispatch authority', async () => {
  const f = fixture(); const id = asAssistantRunId('picker')
  await f.persisted(f.snapshot(id))
  const controller = new AbortController()
  let finish!: () => void
  const result = f.host.withSystemPicker(id, controller.signal, () => new Promise<void>(resolve => { finish = resolve }))
  const rejected = expect(result).rejects.toThrow('cancelled')
  f.host.setVisible(false); controller.abort(); await rejected
  expect(f.pause).toHaveBeenCalledWith(id, 'background_disabled')
  finish(); f.host.setVisible(true); await Promise.resolve()
  expect(() => f.host.assertAdmission(id)).toThrow('background_disabled')
  expect(f.acquire).not.toHaveBeenCalled()
  f.host.stop()
})

test('system picker waiting releases CPU, remains cancellable and never clears a pressure fence', async () => {
  const f = fixture(); const id = asAssistantRunId('picker')
  await f.persisted(f.snapshot(id)); await f.host.enableBackground(id, true)
  const controller = new AbortController()
  const result = f.host.withSystemPicker(id, controller.signal, () => new Promise<never>(() => {}))
  const rejected = expect(result).rejects.toThrow()
  expect(f.release).toHaveBeenCalledTimes(1)
  f.host.setVisible(false)
  await jest.advanceTimersByTimeAsync(10_000)
  expect(f.renew).not.toHaveBeenCalled()
  f.pressure({ level: 'critical' })
  expect(f.pause).toHaveBeenCalledWith(id, 'memory_pressure')
  controller.abort(); await rejected
  f.host.setVisible(true)
  expect(() => f.host.assertAdmission(id)).toThrow('memory_pressure')
  f.host.stop()
})

test('system picker scope cannot be opened without a sole active foreground invocation', async () => {
  const f = fixture(); const id = asAssistantRunId('picker'); const open = jest.fn(async () => 'selected')
  await expect(f.host.withSystemPicker(id, new AbortController().signal, open)).rejects.toThrow()
  await f.persisted(f.snapshot(id))
  const child = f.host.executionStarted({ runId: asAssistantRunId('child'), rootRunId: id })
  await expect(f.host.withSystemPicker(id, new AbortController().signal, open)).rejects.toThrow()
  child()
  f.host.setVisible(false)
  await expect(f.host.withSystemPicker(id, new AbortController().signal, open)).rejects.toThrow()
  expect(open).not.toHaveBeenCalled()
  f.host.stop()
})

test('stored running without a live invocation can neither acquire nor renew a CPU lease', async () => {
  const f = fixture()
  const id = asAssistantRunId('a')
  await f.host.enableBackground(id, true)
  await f.host.persisted(f.snapshot(id))
  await jest.advanceTimersByTimeAsync(10_000)
  expect(f.acquire).not.toHaveBeenCalled()
  expect(f.renew).not.toHaveBeenCalled()
  const finish = f.host.executionStarted({ runId: id, rootRunId: id })
  await f.host.persisted(f.snapshot(id))
  expect(f.acquire).toHaveBeenCalledTimes(1)
  finish()
  await f.host.persisted(f.snapshot(id))
  await jest.advanceTimersByTimeAsync(10_000)
  expect(f.acquire).toHaveBeenCalledTimes(1)
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(f.renew).not.toHaveBeenCalled()
  f.host.stop()
})

test('an old invocation disposer cannot release a resumed generation', async () => {
  const f = fixture()
  const id = asAssistantRunId('a')
  const oldFinish = f.host.executionStarted({ runId: id, rootRunId: id })
  await f.host.persisted(f.snapshot(id))
  await f.host.enableBackground(id, true)
  oldFinish()
  await f.host.persisted(f.snapshot(id, 'paused'))
  f.host.prepareUserResume(id)
  const finish = f.host.executionStarted({ runId: id, rootRunId: id })
  await f.host.persisted(f.snapshot(id))
  f.host.setVisible(false)
  oldFinish(); oldFinish()
  expect(f.release).toHaveBeenCalledTimes(1)
  await jest.advanceTimersByTimeAsync(5_000)
  expect(f.renew).toHaveBeenCalledTimes(1)
  expect(f.renew.mock.calls[0][0].generation).toBe(f.acquire.mock.calls[1][0].generation)
  finish()
  expect(f.release).toHaveBeenCalledTimes(2)
  f.host.stop()
})

test('an active child scope retains the root lease until the whole authorized subtree stops', async () => {
  const f = fixture()
  const id = asAssistantRunId('a')
  const rootFinish = f.host.executionStarted({ runId: id, rootRunId: id })
  const childFinish = f.host.executionStarted({ runId: asAssistantRunId('child'), rootRunId: id })
  await f.host.persisted(f.snapshot(id))
  await f.host.enableBackground(id, true)
  rootFinish()
  await jest.advanceTimersByTimeAsync(5_000)
  expect(f.release).not.toHaveBeenCalled()
  expect(f.renew).toHaveBeenCalledTimes(1)
  childFinish()
  await jest.advanceTimersByTimeAsync(5_000)
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(f.renew).toHaveBeenCalledTimes(1)
  f.host.stop()
})

test('only explicit opt-in acquires; durable waiting releases and has no renewal polling', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('a'))
  expect(f.acquire).not.toHaveBeenCalled()
  await f.host.enableBackground(asAssistantRunId('a'), true)
  await jest.advanceTimersByTimeAsync(5_000)
  expect(f.renew).toHaveBeenCalledTimes(1)
  await f.persisted(f.snapshot('a', 'awaiting-confirmation'))
  expect(f.release).toHaveBeenCalledWith(expect.objectContaining({ runId: 'a' }), 'waiting')
  await jest.advanceTimersByTimeAsync(60_000)
  expect(f.renew).toHaveBeenCalledTimes(1)
  f.host.stop()
})

test('a late acquire after wait is released and cannot renew', async () => {
  const f = fixture()
  let finish!: (value: Awaited<ReturnType<typeof f.acquire>>) => void
  f.acquire.mockImplementationOnce((args) => new Promise((resolve) => { finish = resolve }))
  await f.persisted(f.snapshot('a'))
  const enabling = f.host.enableBackground(asAssistantRunId('a'), true)
  await f.persisted(f.snapshot('a', 'paused'))
  const args = f.acquire.mock.calls[0][0]
  finish({ ok: true, reason: 'acquired', lease: { ...args, startId: 1, leaseToken: 'token', expiresAtElapsedMs: 15_000 } })
  await enabling
  expect(f.release).toHaveBeenCalledTimes(1)
  await jest.advanceTimersByTimeAsync(10_000)
  expect(f.renew).not.toHaveBeenCalled()
  f.host.stop()
})

test('one waiting root does not release another; stale native events cannot pause new work', async () => {
  const f = fixture()
  for (const id of ['a', 'b']) { await f.persisted(f.snapshot(id)); await f.host.enableBackground(asAssistantRunId(id), true) }
  const lease = (await f.acquire.mock.results[1].value).lease
  await f.persisted(f.snapshot('a', 'awaiting-confirmation'))
  f.control({ ...lease, sequence: 1, generation: lease.generation - 1, kind: 'expired', observedAtElapsedMs: 0 })
  expect(f.pause).not.toHaveBeenCalled()
  f.host.setVisible(false)
  await jest.advanceTimersByTimeAsync(5_000)
  expect(f.renew).toHaveBeenCalledTimes(1)
  expect(f.renew).toHaveBeenCalledWith(expect.objectContaining({ runId: 'b' }))
  f.host.stop()
})

test('critical pressure fences dispatch and releases CPU independently of blocked underlying work', async () => {
  const f = fixture()
  let settle!: () => void
  const work = f.resources.runLocal(new AbortController().signal, () => new Promise<void>((resolve) => { settle = resolve }))
  await f.persisted(f.snapshot('a')); await f.host.enableBackground(asAssistantRunId('a'), true)
  f.pressure({ level: 'normal', cacheTrimOnly: true })
  expect(f.pause).not.toHaveBeenCalled()
  f.pressure({ level: 'critical', cacheTrimOnly: false })
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(f.pause).toHaveBeenCalledWith('a', 'memory_pressure')
  expect(() => f.host.assertAdmission('a')).toThrow('memory_pressure')
  f.pressure({ level: 'normal', cacheTrimOnly: false })
  expect(() => f.host.assertAdmission('a')).toThrow('memory_pressure')
  settle(); await work
  await f.persisted(f.snapshot('a', 'paused'))
  f.host.prepareUserResume(asAssistantRunId('a'))
  expect(() => f.host.assertAdmission('a')).not.toThrow()
  f.host.stop()
})

test('an explicit foreground retry can recheck pressure before a run was created', () => {
  const f = fixture()
  f.pressure({ level: 'critical', cacheTrimOnly: false })
  expect(() => f.host.assertAdmission('not-created')).toThrow('memory_pressure')
  f.host.setVisible(false)
  expect(() => f.host.prepareUserResume()).toThrow('visible Activity')
  f.host.setVisible(true)
  expect(() => f.host.assertAdmission('not-created')).toThrow('memory_pressure')

  f.host.prepareUserResume()
  expect(() => f.host.assertAdmission('not-created')).not.toThrow()
  expect(f.acquire).not.toHaveBeenCalled()
  expect(f.pause).not.toHaveBeenCalled()
  f.pressure({ level: 'critical', cacheTrimOnly: false })
  expect(() => f.host.assertAdmission('not-created')).toThrow('memory_pressure')
  f.host.stop()
})

test('a fresh user send does not resume another pressure-paused run', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('existing'))
  f.pressure({ level: 'critical', cacheTrimOnly: false })
  expect(f.pause).toHaveBeenCalledWith('existing', 'memory_pressure')

  f.host.prepareUserResume()
  expect(() => f.host.assertAdmission('new')).not.toThrow()
  expect(() => f.host.assertAdmission('existing')).toThrow('memory_pressure')
  expect(() => f.host.prepareUserResume(asAssistantRunId('existing'))).toThrow('already active')
  expect(f.acquire).not.toHaveBeenCalled()
  f.host.stop()
})

test('backgrounding without opt-in pauses; merely foregrounding cannot clear the dispatch fence', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('a'))
  f.host.setVisible(false)
  expect(f.pause).toHaveBeenCalledWith('a', 'background_disabled')
  f.host.setVisible(true)
  expect(() => f.host.assertAdmission('a')).toThrow('background_disabled')
  expect(f.acquire).not.toHaveBeenCalled()
  f.host.stop()
})

test('old unresolved renewal cannot suppress renewals of a new generation', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('a')); await f.host.enableBackground(asAssistantRunId('a'), true)
  let completeOld!: (value: Awaited<ReturnType<typeof f.renew>>) => void
  f.renew.mockImplementationOnce(() => new Promise((resolve) => { completeOld = resolve }))
  await jest.advanceTimersByTimeAsync(5_000)
  const old = f.renew.mock.calls[0][0]
  await f.persisted(f.snapshot('a', 'paused'))
  await f.persisted(f.snapshot('a'))
  await jest.advanceTimersByTimeAsync(5_000)
  expect(f.renew).toHaveBeenCalledTimes(2)
  completeOld({ ok: true, reason: 'renewed', lease: old })
  await jest.advanceTimersByTimeAsync(5_000)
  expect(f.renew).toHaveBeenCalledTimes(3)
  f.host.stop()
})

test('disable/re-enable during acquisition starts a fresh generation rather than reusing its promise', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('a'))
  let completeOld!: (value: Awaited<ReturnType<typeof f.acquire>>) => void
  f.acquire.mockImplementationOnce(() => new Promise((resolve) => { completeOld = resolve }))
  const first = f.host.enableBackground(asAssistantRunId('a'), true)
  await f.host.enableBackground(asAssistantRunId('a'), false)
  await f.host.enableBackground(asAssistantRunId('a'), true)
  expect(f.acquire).toHaveBeenCalledTimes(2)
  completeOld({ ok: true, reason: 'acquired', lease: { ...f.acquire.mock.calls[0][0], startId: 1, leaseToken: 'old', expiresAtElapsedMs: 15_000 } })
  await first
  f.host.setVisible(false)
  expect(() => f.host.assertAdmission('a')).not.toThrow()
  expect(f.release).toHaveBeenCalledWith(expect.objectContaining({ leaseToken: 'old' }), 'waiting')
  f.host.stop()
})

test('a native stop delivered before the acquire reply fences that pending generation', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('a'))
  let complete!: (value: Awaited<ReturnType<typeof f.acquire>>) => void
  f.acquire.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
  const acquiring = f.host.enableBackground(asAssistantRunId('a'), true)
  const lease = { ...f.acquire.mock.calls[0][0], startId: 1, leaseToken: 'stopped', expiresAtElapsedMs: 15_000 }
  f.control({ ...lease, sequence: 1, kind: 'stop_requested', observedAtElapsedMs: 0 })
  complete({ ok: true, reason: 'acquired', lease })
  await acquiring
  expect(() => f.host.assertAdmission('a')).toThrow('execution_lease_lost')
  expect(f.release).toHaveBeenCalledTimes(1)
  await jest.advanceTimersByTimeAsync(5_000)
  expect(f.renew).not.toHaveBeenCalled()
  f.host.stop()
})

test('duplicate user resume cannot invalidate the generation of an active lease', async () => {
  const f = fixture()
  await f.persisted(f.snapshot('a')); await f.host.enableBackground(asAssistantRunId('a'), true)
  const lease = (await f.acquire.mock.results[0].value).lease
  expect(() => f.host.prepareUserResume(asAssistantRunId('a'))).toThrow('already active')
  f.control({ ...lease, sequence: 1, kind: 'stop_requested', observedAtElapsedMs: 0 })
  expect(() => f.host.assertAdmission('a')).toThrow('execution_lease_lost')
  f.host.stop()
})

test.each(['success', 'stale', 'failure'] as const)(
  'a late native release %s cannot revoke a replacement lease or its renewals', async outcome => {
    const pendingRelease = deferred<unknown>()
    const leases: AndroidAgentExecutionLease[] = []
    const acquire = jest.fn<ReturnType<AndroidAgentExecutionNativeModule['acquire']>, Parameters<AndroidAgentExecutionNativeModule['acquire']>>(
      async ({ runId, generation }) => {
        const startId = leases.length + 1
        const lease = { runId, generation, startId,
          leaseToken: `00000000-0000-0000-0000-${String(startId).padStart(12, '0')}`, expiresAtElapsedMs: 15_000 }
        leases.push(lease)
        return { ok: true, reason: 'acquired', lease }
      },
    )
    const renew = jest.fn<ReturnType<AndroidAgentExecutionNativeModule['renew']>, Parameters<AndroidAgentExecutionNativeModule['renew']>>(
      async identity => ({ ok: true, reason: 'renewed', lease: { ...identity, expiresAtElapsedMs: 20_000 } }),
    )
    const release = jest.fn<ReturnType<AndroidAgentExecutionNativeModule['release']>, Parameters<AndroidAgentExecutionNativeModule['release']>>()
      .mockResolvedValue({ ok: true, reason: 'released' }).mockImplementationOnce(() => pendingRelease.promise)
    const port = createExpoAndroidAgentExecutionPort({ platform: { os: 'android', version: 37 },
      nativeModule: { acquire, renew, release, getState: async () => nativeState() } })
    const pause = jest.fn(async () => undefined)
    const host = createAssistantExecutionHost({ port, resources: createExecutionResources(), pause })
    const runId = asAssistantRunId('release-race')
    host.start()
    const finish = host.executionStarted({ runId, rootRunId: runId })
    try {
      await host.persisted({ id: runId, status: 'running', sequence: 1, waiting: false, pendingSteeringCount: 0 })
      await host.enableBackground(runId, true)
      await host.enableBackground(runId, false)
      await host.enableBackground(runId, true)
      const [old, replacement] = leases
      expect(replacement.generation).toBeGreaterThan(old.generation)
      expect(replacement.leaseToken).not.toBe(old.leaseToken)
      expect(release).toHaveBeenCalledTimes(1)
      expect(release).toHaveBeenCalledWith({ runId, generation: old.generation, startId: old.startId,
        leaseToken: old.leaseToken, reason: 'shutdown' })
      host.setVisible(false)
      expect(() => host.assertAdmission(runId)).not.toThrow()
      await jest.advanceTimersByTimeAsync(5_000)
      expect(renew).toHaveBeenCalledTimes(1)

      if (outcome === 'failure') pendingRelease.reject(new Error('Synthetic late native release failure'))
      else pendingRelease.resolve({ ok: outcome === 'success', reason: outcome === 'success' ? 'released' : 'stale' })
      await jest.advanceTimersByTimeAsync(0)
      expect(() => host.assertAdmission(runId)).not.toThrow()
      await jest.advanceTimersByTimeAsync(5_000)
      expect(renew.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ runId,
        generation: replacement.generation, startId: replacement.startId, leaseToken: replacement.leaseToken }]))
      expect(acquire).toHaveBeenCalledTimes(2)
      expect(release).toHaveBeenCalledTimes(1)
      expect(pause).not.toHaveBeenCalled()
    } finally {
      pendingRelease.resolve({ ok: false, reason: 'stale' })
      finish()
      host.stop()
      await jest.advanceTimersByTimeAsync(0)
    }
  },
)

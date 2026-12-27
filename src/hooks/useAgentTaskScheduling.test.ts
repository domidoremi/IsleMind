import { act, renderHook } from '@testing-library/react-native'
import type { AppStateStatus } from 'react-native'
import { getAgentTaskScheduleImportRetry } from '@/bootstrap/agentTaskScheduleImportRecovery'

function deferred() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const start = jest.fn<Promise<void>, [boolean]>()
let retryStart: () => Promise<void>
const shouldRetryStart = jest.fn<boolean, []>()
const setForeground = jest.fn<Promise<void>, [boolean]>()
const stop = jest.fn()
const report = jest.fn()
const load = jest.fn()
const listeners = new Set<(state: AppStateStatus) => void>()
const removals: jest.Mock[] = []
const appState = {
  currentState: 'active' as AppStateStatus | null,
  addEventListener: jest.fn((_event: string, listener: (state: AppStateStatus) => void) => {
    listeners.add(listener)
    const remove = jest.fn(() => { listeners.delete(listener) })
    removals.push(remove)
    return { remove }
  }),
}
let importReady = Promise.resolve()
const filename = require('node:path').join(__dirname, 'useAgentTaskScheduling.ts')
const { transformTypeScriptModule } = require('../../scripts/node-ts-support')
const hookModule = { exports: {} as typeof import('./useAgentTaskScheduling') }
// Execute the unchanged hook through the repository's CJS transform. Only the
// import microtask is delayed to simulate loading; React effects remain real.
new Function('require', 'module', 'exports', 'Promise', transformTypeScriptModule(
  require('node:fs').readFileSync(filename, 'utf8'), filename,
))((name: string) => {
  if (name === 'react') return require('react')
  if (name === 'react-native') return { AppState: appState }
  if (name === '@/bootstrap/agentTaskScheduleFeedback') return { reportAgentTaskScheduleFailure: report }
  if (name === '@/bootstrap/agentTaskScheduleImportRecovery') return require(name)
  if (name === '@/bootstrap/agentTaskScheduling') {
    load()
    return { agentTaskScheduling: {
      start(value: boolean, retry: () => Promise<void>) { retryStart = retry; return start(value) },
      shouldRetryStart, hasFailedReset: () => false, setForeground, stop,
    } }
  }
  throw new Error(`Unexpected schedule hook dependency: ${name}`)
}, hookModule, hookModule.exports, { resolve: () => importReady })
const { useAgentTaskScheduling } = hookModule.exports

beforeEach(() => {
  start.mockReset().mockResolvedValue(undefined)
  shouldRetryStart.mockReset().mockReturnValue(false)
  setForeground.mockReset().mockResolvedValue(undefined)
  stop.mockReset()
  report.mockReset()
  load.mockReset()
  appState.addEventListener.mockClear()
  appState.currentState = 'active'
  importReady = Promise.resolve()
  listeners.clear()
  removals.length = 0
})

async function emit(state: AppStateStatus) {
  await act(async () => {
    appState.currentState = state
    for (const listener of listeners) listener(state)
  })
}

test('does not load or subscribe until startup is ready', async () => {
  const view = await renderHook<void, { ready: boolean }>(({ ready }) => useAgentTaskScheduling(ready), { initialProps: { ready: false } })
  expect(load).not.toHaveBeenCalled()
  expect(appState.addEventListener).not.toHaveBeenCalled()
  await view.rerender({ ready: true })
  expect(load).toHaveBeenCalledTimes(1)
  expect(start).toHaveBeenCalledWith(true)
  await view.rerender({ ready: false })
  expect(stop).toHaveBeenCalledTimes(1)
  expect(removals[0]).toHaveBeenCalledTimes(1)
})

test.each(['background', 'inactive', null] as const)('treats initial %s as no foreground admission', async state => {
  appState.currentState = state
  await renderHook(() => useAgentTaskScheduling(true))
  expect(start).toHaveBeenCalledWith(false)
})

test('records foreground changes during loading and starts with the latest value', async () => {
  const gate = deferred()
  importReady = gate.promise
  await renderHook(() => useAgentTaskScheduling(true))
  await emit('background')
  expect(setForeground).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  await act(async () => { gate.resolve() })
  expect(start).toHaveBeenCalledTimes(1)
  expect(start).toHaveBeenCalledWith(false)
  await emit('active')
  expect(setForeground).toHaveBeenCalledWith(true)
})

test('a retired import cannot start after unmount or interfere with a replacement root', async () => {
  const gate = deferred()
  importReady = gate.promise
  const retired = await renderHook(() => useAgentTaskScheduling(true))
  await retired.unmount()
  importReady = Promise.resolve()
  const current = await renderHook(() => useAgentTaskScheduling(true))
  expect(start).toHaveBeenCalledTimes(1)
  await act(async () => { gate.resolve() })
  expect(start).toHaveBeenCalledTimes(1)
  expect(stop).not.toHaveBeenCalled()
  expect(listeners.size).toBe(1)
  await current.unmount()
  expect(stop).toHaveBeenCalledTimes(1)
})

test('removes the listener, stops the owner and ignores a queued old AppState callback', async () => {
  const retired = await renderHook(() => useAgentTaskScheduling(true))
  const oldListener = [...listeners][0]
  await retired.unmount()
  expect(stop).toHaveBeenCalledTimes(1)
  expect(removals[0]).toHaveBeenCalledTimes(1)
  await renderHook(() => useAgentTaskScheduling(true))
  await act(async () => { oldListener('background') })
  expect(setForeground).not.toHaveBeenCalled()
  expect(start).toHaveBeenCalledTimes(2)
})

test('observes foreground changes and reports a current failure once', async () => {
  const error = new Error('Synthetic foreground transition failed')
  setForeground.mockRejectedValueOnce(error)
  await renderHook(() => useAgentTaskScheduling(true))
  await emit('background')
  expect(setForeground).toHaveBeenCalledWith(false)
  expect(report).toHaveBeenCalledTimes(1)
  expect(report).toHaveBeenCalledWith(error)
})

test('duplicate active events do not report the same pending foreground failure twice', async () => {
  await renderHook(() => useAgentTaskScheduling(true))
  await emit('background')
  const pending = deferred(), error = new Error('Synthetic foreground reconciliation failure')
  setForeground.mockReturnValue(pending.promise)
  await emit('active')
  await emit('active')
  await act(async () => { pending.reject(error) })
  expect(report.mock.calls).toEqual([[error]])
  expect(setForeground.mock.calls).toEqual([[false], [true]])
})

test('reports module-loading failure without starting or leaving a task owner', async () => {
  const error = new Error('Synthetic module-loading failure')
  load.mockImplementationOnce(() => { throw error })
  const view = await renderHook(() => useAgentTaskScheduling(true))
  expect(report).toHaveBeenCalledWith(error)
  expect(start).not.toHaveBeenCalled()
  const retry = getAgentTaskScheduleImportRetry()
  if (!retry) throw new Error('Expected the failed import to offer a retry')
  await view.unmount()
  expect(getAgentTaskScheduleImportRetry()).toBeUndefined()
  await retry()
  expect(load).toHaveBeenCalledTimes(1)
  expect(stop).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})

test('a real foreground return retires the import retry and keeps the same owner', async () => {
  const error = new Error('Synthetic unavailable bundle')
  load.mockImplementationOnce(() => { throw error })
  const view = await renderHook(() => useAgentTaskScheduling(true))
  const retry = getAgentTaskScheduleImportRetry()
  if (!retry) throw new Error('Expected the failed import to offer a retry')
  await emit('active')
  await emit('inactive')
  await emit('background')
  await retry()
  expect(load).toHaveBeenCalledTimes(1)
  expect(report).toHaveBeenCalledWith(error)
  expect(start).not.toHaveBeenCalled()
  await emit('active')
  expect(getAgentTaskScheduleImportRetry()).toBeUndefined()
  await retry()
  expect(load).toHaveBeenCalledTimes(2)
  expect(start.mock.calls).toEqual([[true]])
  await emit('background')
  await emit('active')
  expect(setForeground.mock.calls).toEqual([[false], [true]])
  expect(start).toHaveBeenCalledTimes(1)
  expect(load).toHaveBeenCalledTimes(2)
  expect(report).toHaveBeenCalledTimes(1)
  await view.unmount()
  expect(stop).toHaveBeenCalledTimes(1)
})

test('a pending reload coalesces further returns and initializes with the latest background intent', async () => {
  load.mockImplementationOnce(() => { throw new Error('Synthetic import failure') })
  await renderHook(() => useAgentTaskScheduling(true))
  const gate = deferred()
  importReady = gate.promise
  await emit('background')
  await emit('active')
  await emit('inactive')
  await emit('active')
  await emit('background')
  expect(start).not.toHaveBeenCalled()
  await act(async () => { gate.resolve() })
  expect(load).toHaveBeenCalledTimes(2)
  expect(start.mock.calls).toEqual([[false]])
  expect(setForeground).not.toHaveBeenCalled()
  await emit('active')
  expect(setForeground).toHaveBeenCalledWith(true)
})

test('a rejected reload after unmount cannot report, retry or stop a replacement owner', async () => {
  load.mockImplementationOnce(() => { throw new Error('Synthetic import failure') })
  const view = await renderHook(() => useAgentTaskScheduling(true))
  const gate = deferred()
  importReady = gate.promise
  await emit('background')
  await emit('active')
  await view.unmount()
  importReady = Promise.resolve()
  await renderHook(() => useAgentTaskScheduling(true))
  load.mockImplementationOnce(() => { throw new Error('Retired reload failed') })
  await act(async () => { gate.resolve() })
  expect(load).toHaveBeenCalledTimes(3)
  expect(report).toHaveBeenCalledTimes(1)
  expect(start.mock.calls).toEqual([[true]])
  expect(stop).not.toHaveBeenCalled()
})

test('a late startup failure after cleanup does not report into a replacement lifetime', async () => {
  const startup = deferred()
  start.mockReturnValueOnce(startup.promise)
  const retired = await renderHook(() => useAgentTaskScheduling(true))
  await retired.unmount()
  await renderHook(() => useAgentTaskScheduling(true))
  await act(async () => { startup.reject(new Error('Retired startup failed')) })
  expect(report).not.toHaveBeenCalled()
  expect(stop).toHaveBeenCalledTimes(1)
})

test('a failed initial start retries automatically on a real foreground return, not duplicate active events', async () => {
  const error = new Error('Synthetic initial schedule read failed')
  start.mockRejectedValueOnce(error)
  shouldRetryStart.mockReturnValueOnce(true)
  await renderHook(() => useAgentTaskScheduling(true))
  expect(report).toHaveBeenCalledTimes(1)
  expect(report).toHaveBeenCalledWith(error)
  await emit('active')
  expect(start).toHaveBeenCalledTimes(1)
  await emit('background')
  expect(start).toHaveBeenCalledTimes(1)
  await emit('active')
  expect(start.mock.calls).toEqual([[true], [true]])
  await emit('background')
  await emit('active')
  expect(start).toHaveBeenCalledTimes(2)
  expect(setForeground).toHaveBeenLastCalledWith(true)
})

test('a failed background initialization can retry when the hydrated root first becomes visible', async () => {
  appState.currentState = 'background'
  start.mockRejectedValueOnce(new Error('Synthetic background initialization failed'))
  shouldRetryStart.mockReturnValueOnce(true)
  await renderHook(() => useAgentTaskScheduling(true))
  await emit('inactive')
  expect(start.mock.calls).toEqual([[false]])
  await emit('active')
  expect(start.mock.calls).toEqual([[false], [true]])
})

test('foreground events do not overlap a pending start or replay a start automatically after its failure', async () => {
  const pending = deferred()
  start.mockReturnValueOnce(pending.promise)
  await renderHook(() => useAgentTaskScheduling(true))
  await emit('background')
  await emit('active')
  expect(start).toHaveBeenCalledTimes(1)
  expect(setForeground.mock.calls).toEqual([[false], [true]])
  await act(async () => { pending.reject(new Error('Synthetic late startup failure')) })
  shouldRetryStart.mockReturnValueOnce(true)
  expect(start).toHaveBeenCalledTimes(1)
  expect(report).toHaveBeenCalledTimes(1)
  await emit('background')
  await emit('active')
  expect(start).toHaveBeenCalledTimes(2)
})

test('a retained retry cannot overlap startup or restart a retired root', async () => {
  const pending = deferred()
  start.mockReturnValueOnce(pending.promise)
  const root = await renderHook(() => useAgentTaskScheduling(true))
  const retry = retryStart
  await retry()
  expect(start).toHaveBeenCalledTimes(1)
  await act(async () => { pending.reject(new Error('Synthetic startup failure')) })
  await root.unmount()
  await renderHook(() => useAgentTaskScheduling(true))
  await retry()
  expect(start.mock.calls).toEqual([[true], [true]])
  expect(report).toHaveBeenCalledTimes(1)
})

test('a failed root cannot restart through its queued foreground callback after unmount', async () => {
  start.mockRejectedValueOnce(new Error('Synthetic failed retired root'))
  shouldRetryStart.mockReturnValueOnce(true)
  const retired = await renderHook(() => useAgentTaskScheduling(true))
  const callback = [...listeners][0]
  await emit('background')
  await retired.unmount()
  await act(async () => { callback('active') })
  expect(start).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
})

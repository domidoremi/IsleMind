import { act, renderHook } from '@testing-library/react-native'
import { AccessibilityInfo, Platform } from 'react-native'
import { useTransparencyPreference } from './useTransparencyPreference'

const transparencyInfo: {
  addEventListener(event: 'reduceTransparencyChanged', listener: (enabled: boolean) => void): { remove(): void }
  isReduceTransparencyEnabled(): Promise<boolean>
} = AccessibilityInfo

function deferredPreference() {
  let resolve!: (enabled: boolean) => void
  const promise = new Promise<boolean>(complete => { resolve = complete })
  return { promise, resolve }
}

beforeEach(() => { jest.clearAllMocks() })
afterEach(() => { jest.restoreAllMocks() })

it('shares one native listener and initial read across overlapping consumers', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  const initial = deferredPreference()
  let emit!: (enabled: boolean) => void
  const remove = jest.fn()
  const subscribe = jest.spyOn(transparencyInfo, 'addEventListener').mockImplementation((event, listener) => {
    expect(event).toBe('reduceTransparencyChanged')
    emit = listener
    return { remove }
  })
  const read = jest.spyOn(transparencyInfo, 'isReduceTransparencyEnabled').mockReturnValue(initial.promise)
  const first = await renderHook(() => useTransparencyPreference())
  const second = await renderHook(() => useTransparencyPreference())
  expect(first.result.current).toBe(true)
  expect(second.result.current).toBe(true)
  expect(subscribe).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledTimes(1)

  await act(async () => { initial.resolve(false) })
  expect(first.result.current).toBe(false)
  expect(second.result.current).toBe(false)
  await act(() => emit(true))
  expect(first.result.current).toBe(true)
  expect(second.result.current).toBe(true)
  await first.rerender(undefined)
  expect(subscribe).toHaveBeenCalledTimes(1)

  await first.unmount()
  expect(remove).not.toHaveBeenCalled()
  await second.unmount()
  expect(remove).toHaveBeenCalledTimes(1)
})

it('keeps a native change newer than the initial query', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  const initial = deferredPreference()
  let emit!: (enabled: boolean) => void
  jest.spyOn(transparencyInfo, 'addEventListener').mockImplementation((_event, listener) => {
    emit = listener
    return { remove: jest.fn() }
  })
  jest.spyOn(transparencyInfo, 'isReduceTransparencyEnabled').mockReturnValue(initial.promise)
  const hook = await renderHook(() => useTransparencyPreference())
  await act(() => emit(true))
  await act(async () => { initial.resolve(false) })
  expect(hook.result.current).toBe(true)
  await hook.unmount()
})

it('keeps the opaque fallback after an iOS query fails and still follows subsequent events', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  let emit!: (enabled: boolean) => void
  jest.spyOn(transparencyInfo, 'addEventListener').mockImplementation((_event, listener) => {
    emit = listener
    return { remove: jest.fn() }
  })
  jest.spyOn(transparencyInfo, 'isReduceTransparencyEnabled').mockRejectedValue(new Error('unavailable'))
  const hook = await renderHook(() => useTransparencyPreference())
  expect(hook.result.current).toBe(true)
  await act(() => emit(false))
  expect(hook.result.current).toBe(false)
  await hook.unmount()
})

it('refreshes after the last consumer leaves and ignores callbacks from the previous subscription', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  const old = deferredPreference()
  const fresh = deferredPreference()
  const handlers: Array<(enabled: boolean) => void> = []
  const remove = jest.fn()
  jest.spyOn(transparencyInfo, 'addEventListener').mockImplementation((_event, listener) => {
    handlers.push(listener)
    return { remove }
  })
  const read = jest.spyOn(transparencyInfo, 'isReduceTransparencyEnabled')
    .mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  const first = await renderHook(() => useTransparencyPreference())
  await first.unmount()
  const resumed = await renderHook(() => useTransparencyPreference())
  expect(read).toHaveBeenCalledTimes(2)
  await act(async () => { fresh.resolve(false) })
  expect(resumed.result.current).toBe(false)
  await act(async () => { handlers[0](true); old.resolve(true) })
  expect(resumed.result.current).toBe(false)
  await act(() => handlers[1](true))
  expect(resumed.result.current).toBe(true)
  await resumed.unmount()
  expect(remove).toHaveBeenCalledTimes(2)
})

describe('Web transparency preferences', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const preferences = [
    '(prefers-reduced-transparency: reduce)', '(forced-colors: active)', '(prefers-contrast: more)',
  ]

  function browser(legacy = false) {
    const queries = preferences.map(() => {
      const listeners = new Set<() => void>()
      const add = jest.fn((listener: () => void) => { listeners.add(listener) })
      const remove = jest.fn((listener: () => void) => { listeners.delete(listener) })
      return {
        matches: false, listeners, add, remove,
        ...(legacy ? { addListener: add, removeListener: remove } : {
          addEventListener: jest.fn((_event: string, listener: () => void) => add(listener)),
          removeEventListener: jest.fn((_event: string, listener: () => void) => remove(listener)),
        }),
      }
    })
    const matchMedia = jest.fn((query: string) => queries[preferences.indexOf(query)])
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { matchMedia } })
    return { queries, matchMedia }
  }

  beforeEach(() => { jest.replaceProperty(Platform, 'OS', 'web') })
  afterEach(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  })

  it.each([false, true])('shares all media queries and releases them after the final consumer (legacy: %s)', async legacy => {
    const { queries, matchMedia } = browser(legacy)
    const renders: boolean[] = []
    const first = await renderHook(() => {
      const reduced = useTransparencyPreference()
      renders.push(reduced)
      return reduced
    })
    const second = await renderHook(() => useTransparencyPreference())
    expect(renders[0]).toBe(false)
    expect(first.result.current).toBe(false)
    expect(second.result.current).toBe(false)
    expect(matchMedia).toHaveBeenCalledTimes(3)
    expect(queries.map(query => query.add.mock.calls.length)).toEqual([1, 1, 1])

    for (const query of queries) {
      await act(() => { query.matches = true; for (const notify of query.listeners) notify() })
      expect(first.result.current).toBe(true)
      expect(second.result.current).toBe(true)
      await act(() => { query.matches = false; for (const notify of query.listeners) notify() })
      expect(first.result.current).toBe(false)
      expect(second.result.current).toBe(false)
    }
    await first.unmount()
    expect(queries.map(query => query.remove.mock.calls.length)).toEqual([0, 0, 0])
    await second.unmount()
    expect(queries.map(query => query.remove.mock.calls.length)).toEqual([1, 1, 1])
    expect(queries.every(query => query.listeners.size === 0)).toBe(true)
  })

  it('reads current media snapshots on render when a preference event was missed', async () => {
    const { queries } = browser()
    const hook = await renderHook(() => useTransparencyPreference())
    queries[1].matches = true
    await hook.rerender(undefined)
    expect(hook.result.current).toBe(true)
    await act(() => { queries[1].matches = false; for (const notify of queries[1].listeners) notify() })
    expect(hook.result.current).toBe(false)
    await hook.unmount()
  })

  it('uses an opaque fallback when media queries are unavailable', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} })
    const hook = await renderHook(() => useTransparencyPreference())
    expect(hook.result.current).toBe(true)
    await hook.unmount()
  })
})

it('keeps Android transparency available without subscribing to iOS accessibility', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const subscribe = jest.spyOn(transparencyInfo, 'addEventListener')
  const read = jest.spyOn(transparencyInfo, 'isReduceTransparencyEnabled')
  const hook = await renderHook(() => useTransparencyPreference())
  expect(hook.result.current).toBe(false)
  expect(subscribe).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  await hook.unmount()
})

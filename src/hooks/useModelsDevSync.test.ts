import { act, renderHook } from '@testing-library/react-native'
import { AppState, type AppStateStatus } from 'react-native'
import { createModelsDevSync, MODELS_DEV_REFRESH_INTERVAL_MS, MODELS_DEV_RETRY_INTERVAL_MS } from '@/modules/providers/modelsDevSync'
import { useModelsDevSync } from './useModelsDevSync'

const mockHydrate = jest.fn().mockResolvedValue(undefined)
const mockRefresh = jest.fn().mockResolvedValue('updated')
const mockNextRefresh = jest.fn()
const mockNetworkRemove = jest.fn()
let mockNetwork: (state: { isConnected: boolean; isInternetReachable: boolean }) => void
let mockInitialNetwork: Promise<unknown>
jest.mock('@/bootstrap/modelsDevSync', () => ({ modelsDevSync: {
  hydrate: () => mockHydrate(), refresh: (...args: unknown[]) => mockRefresh(...args), nextRefreshDelayMs: () => mockNextRefresh(),
} }))
jest.mock('expo-network', () => ({
  getNetworkStateAsync: () => mockInitialNetwork,
  addNetworkStateListener: (listener: typeof mockNetwork) => { mockNetwork = listener; return { remove: mockNetworkRemove } },
}))

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  mockHydrate.mockResolvedValue(undefined)
  mockRefresh.mockResolvedValue('updated')
  mockNextRefresh.mockReturnValue(MODELS_DEV_REFRESH_INTERVAL_MS)
  mockInitialNetwork = Promise.resolve({ isConnected: true, isInternetReachable: true })
})
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers() })

it('waits for app readiness, schedules refreshes and removes listeners on unmount', async () => {
  const remove = jest.fn()
  jest.spyOn(AppState, 'addEventListener').mockImplementation(() => ({ remove }))
  let ready = false
  const hook = await renderHook(() => useModelsDevSync(ready))
  expect(mockHydrate).not.toHaveBeenCalled()
  ready = true
  await hook.rerender(undefined)
  expect(mockHydrate).toHaveBeenCalledTimes(1)
  expect(mockRefresh).toHaveBeenCalledTimes(1)
  await act(async () => jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000))
  expect(mockRefresh).toHaveBeenCalledTimes(2)
  await act(async () => hook.unmount())
  expect(remove).toHaveBeenCalledTimes(1)
  expect(mockNetworkRemove).toHaveBeenCalledTimes(1)
  await act(async () => jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000))
  expect(mockRefresh).toHaveBeenCalledTimes(2)
})

it('revokes a queued refresh gate when its hook is unmounted', async () => {
  let activity!: (state: AppStateStatus) => void
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => { activity = listener; return { remove: jest.fn() } })
  let finishRefresh!: (result: string) => void
  mockRefresh.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve }))
  const hook = await renderHook(() => useModelsDevSync(true))
  const canRefresh = mockRefresh.mock.calls[0][0] as () => boolean
  expect(canRefresh()).toBe(true)
  await hook.unmount()
  expect(canRefresh()).toBe(false)

  await act(async () => {
    activity('active')
    mockNetwork({ isConnected: true, isInternetReachable: true })
    finishRefresh('skipped')
    await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
  })
  expect(canRefresh()).toBe(false)
  expect(mockRefresh).toHaveBeenCalledTimes(1)
})

it('loads cache offline, resumes on network recovery and pauses in the background', async () => {
  let activity!: (state: any) => void
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => { activity = listener; return { remove: jest.fn() } })
  mockInitialNetwork = Promise.resolve({ isConnected: false, isInternetReachable: false })
  const hook = await renderHook(() => useModelsDevSync(true))
  expect(mockHydrate).toHaveBeenCalledTimes(1)
  expect(mockRefresh).not.toHaveBeenCalled()
  await act(async () => mockNetwork({ isConnected: true, isInternetReachable: true }))
  expect(mockRefresh).toHaveBeenCalledTimes(1)
  await act(async () => activity('background'))
  await act(async () => jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000))
  expect(mockRefresh).toHaveBeenCalledTimes(1)
  await act(async () => activity('active'))
  expect(mockRefresh).toHaveBeenCalledTimes(2)
  await act(async () => hook.unmount())
})

it('ignores an initial network result that arrives after a newer offline event', async () => {
  let resolve!: (state: unknown) => void
  mockInitialNetwork = new Promise(yes => { resolve = yes })
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const hook = await renderHook(() => useModelsDevSync(true))
  await act(async () => mockNetwork({ isConnected: false, isInternetReachable: false }))
  await act(async () => resolve({ isConnected: true, isInternetReachable: true }))
  expect(mockRefresh).not.toHaveBeenCalled()
  await act(async () => hook.unmount())
})

it('waits for network information before refreshing on a foreground event', async () => {
  let activity!: (state: AppStateStatus) => void
  let finishNetwork!: (state: unknown) => void
  mockInitialNetwork = new Promise(resolve => { finishNetwork = resolve })
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => { activity = listener; return { remove: jest.fn() } })
  const hook = await renderHook(() => useModelsDevSync(true))

  await act(async () => activity('active'))
  expect(mockRefresh).not.toHaveBeenCalled()
  await act(async () => finishNetwork({ isConnected: false, isInternetReachable: false }))
  expect(mockRefresh).not.toHaveBeenCalled()
  await act(async () => mockNetwork({ isConnected: true, isInternetReachable: true }))
  expect(mockRefresh).toHaveBeenCalledTimes(1)
  await hook.unmount()
})

it('still attempts refresh when the platform cannot report network state', async () => {
  mockInitialNetwork = Promise.reject(new Error('Connectivity state unavailable'))
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const hook = await renderHook(() => useModelsDevSync(true))
  expect(mockRefresh).toHaveBeenCalledTimes(1)
  await hook.unmount()
})

it.each(['background', 'offline'] as const)('does not start a catalog request when cache hydration finishes %s', async interruption => {
  let activity!: (state: AppStateStatus) => void
  let finishCache!: (value: unknown) => void
  const loadCatalog = jest.fn(async () => ({ openai: { id: 'openai', models: { chat: { id: 'chat', limit: { context: 65536 } } } } }))
  const sync = createModelsDevSync({ readCache: () => new Promise(resolve => { finishCache = resolve }),
    loadCatalog, writeCache: async () => {}, publish: jest.fn() })
  mockHydrate.mockImplementation(sync.hydrate)
  mockRefresh.mockImplementation(sync.refresh)
  mockNextRefresh.mockImplementation(sync.nextRefreshDelayMs)
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => { activity = listener; return { remove: jest.fn() } })
  const hook = await renderHook(() => useModelsDevSync(true))

  await act(async () => {
    if (interruption === 'background') activity('background')
    else mockNetwork({ isConnected: false, isInternetReachable: false })
    finishCache(undefined)
  })
  expect(loadCatalog).not.toHaveBeenCalled()
  await act(async () => {
    if (interruption === 'background') activity('active')
    else mockNetwork({ isConnected: true, isInternetReachable: true })
  })
  expect(loadCatalog).toHaveBeenCalledTimes(1)
  await hook.unmount()
})

it.each(['background', 'offline'] as const)('rechecks %s before starting a queued catalog request after hydration', async interruption => {
  let activity!: (state: AppStateStatus) => void
  let finishNetwork!: (state: unknown) => void
  mockInitialNetwork = new Promise(resolve => { finishNetwork = resolve })
  const loadCatalog = jest.fn(async () => ({ openai: { id: 'openai', models: { chat: { id: 'chat', limit: { context: 65536 } } } } }))
  const publish = jest.fn()
  const sync = createModelsDevSync({ readCache: async () => undefined, loadCatalog, writeCache: async () => {}, publish })
  mockHydrate.mockImplementation(sync.hydrate)
  mockRefresh.mockImplementation(sync.refresh)
  mockNextRefresh.mockImplementation(sync.nextRefreshDelayMs)
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => { activity = listener; return { remove: jest.fn() } })
  const hook = await renderHook(() => useModelsDevSync(true))
  await act(async () => {
    activity('background')
    finishNetwork({ isConnected: true, isInternetReachable: true })
  })
  expect(loadCatalog).not.toHaveBeenCalled()

  await act(async () => {
    activity('active')
    expect(loadCatalog).not.toHaveBeenCalled()
    if (interruption === 'background') activity('background')
    else mockNetwork({ isConnected: false, isInternetReachable: false })
  })
  expect(loadCatalog).not.toHaveBeenCalled()
  expect(publish).not.toHaveBeenCalled()
  expect(sync.nextRefreshAt()).toBe(0)
  await act(async () => {
    if (interruption === 'background') activity('active')
    else mockNetwork({ isConnected: true, isInternetReachable: true })
  })
  expect(loadCatalog).toHaveBeenCalledTimes(1)
  expect(publish).toHaveBeenCalledTimes(1)
  await hook.unmount()
})

it.each((['background', 'offline'] as const).flatMap(interruption => [-1, 1].map(direction => ({ interruption, direction }))))(
  'keeps the remaining retry wait after a $direction-day clock shift while $interruption', async ({ interruption, direction }) => {
    let activity!: (state: AppStateStatus) => void
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => { activity = listener; return { remove: jest.fn() } })
    const loadCatalog = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      openai: { id: 'openai', models: { chat: { id: 'chat', limit: { context: 65536 } } } },
    })
    const sync = createModelsDevSync({ readCache: async () => undefined, loadCatalog, writeCache: async () => {}, publish: jest.fn() })
    mockHydrate.mockImplementation(sync.hydrate)
    mockRefresh.mockImplementation(sync.refresh)
    mockNextRefresh.mockImplementation(sync.nextRefreshDelayMs)
    const hook = await renderHook(() => useModelsDevSync(true))
    try {
      expect(loadCatalog).toHaveBeenCalledTimes(1)
      await act(async () => jest.advanceTimersByTimeAsync(5 * 60_000))
      await act(async () => {
        if (interruption === 'background') activity('background')
        else mockNetwork({ isConnected: false, isInternetReachable: false })
      })
      // React act queues microtasks that Jest also counts as pending timers.
      jest.runAllTicks()
      expect(jest.getTimerCount()).toBe(0)
      jest.setSystemTime(Date.now() + direction * 86_400_000)
      await act(async () => {
        if (interruption === 'background') activity('active')
        else mockNetwork({ isConnected: true, isInternetReachable: true })
      })
      expect(loadCatalog).toHaveBeenCalledTimes(1)

      await act(async () => jest.advanceTimersByTimeAsync(MODELS_DEV_RETRY_INTERVAL_MS - 5 * 60_000 - 1))
      expect(loadCatalog).toHaveBeenCalledTimes(1)
      await act(async () => jest.advanceTimersByTimeAsync(1))
      expect(loadCatalog).toHaveBeenCalledTimes(2)
    } finally { await hook.unmount() }
    jest.runAllTicks()
    expect(jest.getTimerCount()).toBe(0)
  },
)

it.each([-1, 1])('keeps the successful catalog refresh interval after a %i-day clock shift on foreground recovery', async direction => {
  let activity!: (state: AppStateStatus) => void
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => { activity = listener; return { remove: jest.fn() } })
  const loadCatalog = jest.fn(async () => ({ openai: { id: 'openai', models: { chat: { id: 'chat', limit: { context: 65536 } } } } }))
  const sync = createModelsDevSync({ readCache: async () => undefined, loadCatalog, writeCache: async () => {}, publish: jest.fn() })
  mockHydrate.mockImplementation(sync.hydrate)
  mockRefresh.mockImplementation(sync.refresh)
  mockNextRefresh.mockImplementation(sync.nextRefreshDelayMs)
  const hook = await renderHook(() => useModelsDevSync(true))
  try {
    expect(loadCatalog).toHaveBeenCalledTimes(1)
    await act(async () => jest.advanceTimersByTimeAsync(5 * 60_000))
    await act(async () => activity('background'))
    jest.setSystemTime(Date.now() + direction * 86_400_000)
    await act(async () => activity('active'))
    expect(loadCatalog).toHaveBeenCalledTimes(1)

    await act(async () => jest.advanceTimersByTimeAsync(MODELS_DEV_REFRESH_INTERVAL_MS - 5 * 60_000 - 1))
    expect(loadCatalog).toHaveBeenCalledTimes(1)
    await act(async () => jest.advanceTimersByTimeAsync(1))
    expect(loadCatalog).toHaveBeenCalledTimes(2)
  } finally { await hook.unmount() }
  jest.runAllTicks()
  expect(jest.getTimerCount()).toBe(0)
})

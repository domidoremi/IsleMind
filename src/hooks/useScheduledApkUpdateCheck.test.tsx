import { act, renderHook } from '@testing-library/react-native'
import { Platform } from 'react-native'
import * as Network from 'expo-network'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { useSettingsStore } from '@/store/settingsStore'
import type { ApkUpdateResult } from '@/platform/native/androidApkUpdates'
import { publishManualApkUpdateCheckResult, useScheduledApkUpdateCheck } from './useScheduledApkUpdateCheck'

const mockCheck = jest.fn<Promise<ApkUpdateResult>, [{
  channel: 'stable' | 'every-release'
  signal: AbortSignal
}]>()
let mockNetwork: ((state: Network.NetworkState) => void) | undefined
const mockRemove = jest.fn()
jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  addNetworkStateListener: (listener: typeof mockNetwork) => { mockNetwork = listener; return { remove: mockRemove } },
}))
jest.mock('@/platform/native/appDistribution', () => ({ isGooglePlayDistribution: () => false }))
jest.mock('@/platform/native/androidApkUpdates', () => ({
  checkLatestApkReleaseSilently: (...args: Parameters<typeof mockCheck>) => mockCheck(...args),
  shouldRecordApkUpdateCheck: (result: ApkUpdateResult) => ['available', 'unavailable'].includes(result.status),
  getVersionSnapshot: () => ({ appVersion: '1.1.4', buildVersion: '129' }),
}))
const initial = useSettingsStore.getState()
const originalOS = Platform.OS
const latest: ApkUpdateResult = { status: 'unavailable', message: 'Current' }
async function tick(ms = 0) { await act(async () => { await jest.advanceTimersByTimeAsync(ms) }) }
beforeEach(() => {
  jest.useFakeTimers().setSystemTime(1_000_000_000)
  jest.clearAllMocks()
  Platform.OS = 'android'
  appUpdateActivity.setForeground(true)
  useSettingsStore.setState({ ...initial,
    updateSettings: async (updates) => useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, ...updates } }),
    settings: { ...initial.settings,
    autoUpdateCheckEnabled: true, apkUpdateChannel: 'stable', lastApkUpdateCheckAt: undefined,
  } }, true)
  mockCheck.mockReset().mockResolvedValue(latest)
  jest.mocked(Network.getNetworkStateAsync).mockResolvedValue({ isConnected: true, isInternetReachable: true })
})
afterEach(() => {
  Platform.OS = originalOS
  appUpdateActivity.setForeground(false)
  useSettingsStore.setState(initial, true)
  jest.useRealTimers()
})

it('waits for enabled hydration and keeps success timestamps bound to the selected channel', async () => {
  let enabled = false
  const hook = await renderHook(() => useScheduledApkUpdateCheck(enabled))
  await tick()
  expect(mockCheck).not.toHaveBeenCalled()
  enabled = true
  await hook.rerender(undefined); await tick()
  expect(mockCheck).toHaveBeenCalledWith({ channel: 'stable', signal: expect.anything() })
  expect(useSettingsStore.getState().settings).toMatchObject({ lastApkUpdateCheckAt: Date.now(), lastApkUpdateCheckChannel: 'stable' })
  await hook.unmount()
})

it.each([-1, 1])('keeps the remaining foreground check interval after a %i-day wall clock shift', async direction => {
  useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, apkUpdateCheckIntervalMinutes: 30 } })
  const hook = await renderHook(() => useScheduledApkUpdateCheck(true))
  try {
    await tick()
    expect(mockCheck).toHaveBeenCalledTimes(1)
    await tick(5_000)
    await act(() => appUpdateActivity.setForeground(false))
    jest.setSystemTime(Date.now() + direction * 86_400_000)
    await act(() => appUpdateActivity.setForeground(true))
    await tick()
    expect(mockCheck).toHaveBeenCalledTimes(1)

    await tick(30 * 60_000 - 5_001)
    expect(mockCheck).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(mockCheck).toHaveBeenCalledTimes(2)
    expect(useSettingsStore.getState().settings).toMatchObject({ lastApkUpdateCheckAt: Date.now(), lastApkUpdateCheckChannel: 'stable' })
  } finally { await hook.unmount() }
})

it('fails closed on unknown network and resumes once connectivity is positively known', async () => {
  jest.mocked(Network.getNetworkStateAsync).mockResolvedValue({})
  const hook = await renderHook(() => useScheduledApkUpdateCheck(true))
  await tick(60_000)
  expect(mockCheck).not.toHaveBeenCalled()
  await act(() => mockNetwork?.({ isConnected: true, isInternetReachable: true })); await tick()
  expect(mockCheck).toHaveBeenCalledTimes(1)
  await hook.unmount()
})

it('does not publish an old channel response after a switch', async () => {
  let resolve!: (value: ApkUpdateResult) => void
  let requestSignal: AbortSignal | undefined
  mockCheck.mockImplementationOnce(({ signal }) => {
    requestSignal = signal
    return new Promise((yes) => { resolve = yes })
  })
  const hook = await renderHook(() => useScheduledApkUpdateCheck(true))
  await tick()
  await act(() => useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, apkUpdateChannel: 'every-release' } }))
  expect(requestSignal?.aborted).toBe(true)
  await act(() => resolve({ status: 'available', message: 'Old channel' })); await tick()
  expect(mockCheck.mock.calls.map(([options]) => options.channel)).toEqual(['stable', 'every-release'])
  expect(hook.result.current).toBeNull()
  expect(useSettingsStore.getState().settings.lastApkUpdateCheckChannel).toBe('every-release')
  await hook.unmount()
})

it('does not publish a superseded response after switching back to its original channel', async () => {
  let resolveFirst!: (value: ApkUpdateResult) => void
  let resolveCurrent!: (value: ApkUpdateResult) => void
  let firstSignal: AbortSignal | undefined
  mockCheck.mockImplementationOnce(({ signal }) => {
    firstSignal = signal
    return new Promise((yes) => { resolveFirst = yes })
  }).mockImplementationOnce(() => new Promise((yes) => { resolveCurrent = yes }))
  const hook = await renderHook(() => useScheduledApkUpdateCheck(true))
  await tick()
  for (const apkUpdateChannel of ['every-release', 'stable'] as const) {
    await act(() => useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, apkUpdateChannel } }))
  }
  expect(firstSignal?.aborted).toBe(true)
  await act(() => resolveFirst({ status: 'available', message: 'Superseded response' })); await tick()
  expect(hook.result.current).toBeNull()
  expect(useSettingsStore.getState().settings.lastApkUpdateCheckAt).toBeUndefined()
  expect(mockCheck.mock.calls.map(([options]) => options.channel)).toEqual(['stable', 'stable'])
  await act(() => resolveCurrent(latest)); await tick()
  expect(useSettingsStore.getState().settings).toMatchObject({ lastApkUpdateCheckAt: Date.now(), lastApkUpdateCheckChannel: 'stable' })
  await hook.unmount()
})

it('removes all subscriptions and ignores late work after disposal', async () => {
  let resolve!: (value: ApkUpdateResult) => void
  let requestSignal: AbortSignal | undefined
  mockCheck.mockImplementationOnce(({ signal }) => {
    requestSignal = signal
    return new Promise((yes) => { resolve = yes })
  })
  const hook = await renderHook(() => useScheduledApkUpdateCheck(true))
  await tick(); await hook.unmount()
  expect(requestSignal?.aborted).toBe(true)
  resolve(latest); await tick()
  expect(mockRemove).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().settings.lastApkUpdateCheckAt).toBeUndefined()
})

it.each(['disabled', 'offline', 'background'] as const)('cancels an interrupted check and resumes without backoff after being %s', async (state) => {
  let requestSignal: AbortSignal | undefined
  mockCheck.mockImplementationOnce(({ signal }) => {
    requestSignal = signal
    return new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ status: 'cancelled', message: 'Cancelled' }), { once: true })
    })
  })
  const hook = await renderHook(() => useScheduledApkUpdateCheck(true))
  await tick()
  expect(requestSignal?.aborted).toBe(false)

  if (state === 'disabled') {
    await act(() => useSettingsStore.setState({
      settings: { ...useSettingsStore.getState().settings, autoUpdateCheckEnabled: false },
    }))
  } else if (state === 'offline') {
    await act(() => mockNetwork?.({ isConnected: false, isInternetReachable: false }))
  } else {
    await act(() => appUpdateActivity.setForeground(false))
  }
  await tick()

  expect(requestSignal?.aborted).toBe(true)
  expect(mockCheck).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().settings.lastApkUpdateCheckAt).toBeUndefined()

  if (state === 'disabled') {
    await act(() => useSettingsStore.setState({
      settings: { ...useSettingsStore.getState().settings, autoUpdateCheckEnabled: true },
    }))
  } else if (state === 'offline') {
    await act(() => mockNetwork?.({ isConnected: true, isInternetReachable: true }))
  } else {
    await act(() => appUpdateActivity.setForeground(true))
  }
  await tick()

  expect(mockCheck).toHaveBeenCalledTimes(2)
  expect(useSettingsStore.getState().settings.lastApkUpdateCheckAt).toBe(Date.now())
  await hook.unmount()
})

it('syncs manual check outcomes on the active channel and fences older in-flight automatic checks', async () => {
  const candidate: ApkUpdateResult = {
    status: 'available',
    message: 'Available',
    currentVersion: { appVersion: '1.1.4', buildVersion: '129', updateMode: 'apk', hotUpdateMode: 'disabled' },
    release: {
      version: '1.2.0', versionCode: 130, tagName: 'v1.2.0', name: 'Release 1.2.0',
      htmlUrl: 'https://example.test/r', apkUrl: 'https://example.test/a.apk',
      apkName: 'a.apk', publishedAt: null, sha256: 'a'.repeat(64),
    },
  }
  mockCheck.mockResolvedValueOnce(candidate)
  const hook = await renderHook(() => useScheduledApkUpdateCheck(true))
  await tick()
  expect(hook.result.current).toEqual(candidate)

  await act(() => publishManualApkUpdateCheckResult('every-release', null))
  expect(hook.result.current).toEqual(candidate)

  await act(() => publishManualApkUpdateCheckResult('stable', null))
  expect(hook.result.current).toBeNull()

  let resolveSlowAuto!: (value: ApkUpdateResult) => void
  mockCheck.mockImplementationOnce(() => new Promise((resolve) => { resolveSlowAuto = resolve }))
  await act(() => useSettingsStore.setState({
    settings: { ...useSettingsStore.getState().settings, apkUpdateChannel: 'every-release' },
  }))
  await tick()
  const manualTime = Date.now() + 5_000
  jest.setSystemTime(manualTime)
  await act(() => {
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        lastApkUpdateCheckAt: manualTime,
        lastApkUpdateCheckChannel: 'every-release',
      },
    })
    publishManualApkUpdateCheckResult('every-release', candidate)
  })
  expect(hook.result.current).toEqual(candidate)

  jest.setSystemTime(manualTime + 5_000)
  await act(() => resolveSlowAuto({ status: 'unavailable', message: 'Stale response' }))
  await tick()
  expect(hook.result.current).toEqual(candidate)
  expect(useSettingsStore.getState().settings.lastApkUpdateCheckAt).toBe(manualTime)
  await hook.unmount()
})

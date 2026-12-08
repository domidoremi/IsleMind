import { act, renderHook, waitFor } from '@testing-library/react-native'
import { useRoutingCredentialCounts } from './useRoutingCredentialCounts'
import type { ModelRouteTarget } from '@/core/modelRoutingPlan'
import type { AIProvider } from '@/types/providerContracts'

const mockHydrate = jest.fn()
const mockCredentialListeners = new Map<string, Set<() => void>>()
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: (state: unknown) => unknown) => select({ hydrateProviderKey: mockHydrate }) }))
jest.mock('@/bootstrap/secureCredentialStorage', () => ({
  subscribeProviderCredentialChanges: (providerId: string, listener: () => void) => {
    const listeners = mockCredentialListeners.get(providerId) ?? new Set<() => void>()
    mockCredentialListeners.set(providerId, listeners)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) mockCredentialListeners.delete(providerId)
    }
  },
}))
const provider: AIProvider = { id: 'a', name: 'A', type: 'openai-compatible', apiKey: '', enabled: true, models: ['Model'],
  credentialGroups: [{ id: 'owner', label: 'Owner', enabled: true, availableModels: ['Model'], apiKey: '' }] }
const targets = [{ providerId: 'a', model: 'Model' }]
const keyed = { ...provider, credentialGroups: [{ ...provider.credentialGroups![0], apiKey: 'synthetic-secret' }] }
beforeEach(() => { mockHydrate.mockReset(); mockCredentialListeners.clear() })

it('counts securely stored keys without keeping them in the result or changing metadata', async () => {
  mockHydrate.mockResolvedValue(keyed)
  const providers = [provider]
  const view = await renderHook(() => useRoutingCredentialCounts(providers, targets))
  await waitFor(() => expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 1 }))
  expect(mockHydrate).toHaveBeenCalledWith('a', { providers: [provider], signal: expect.any(AbortSignal) })
  expect(JSON.stringify(view.result.current)).not.toContain('synthetic-secret')
  expect(provider.credentialGroups![0].apiKey).toBe('')
})

it('reports an unreadable key count without claiming zero and allows retry', async () => {
  mockHydrate.mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValue(keyed)
  const providers = [provider]
  const view = await renderHook(() => useRoutingCredentialCounts(providers, targets))
  await waitFor(() => expect(view.result.current.counts.a).toEqual({ status: 'failed' }))
  await act(() => view.result.current.retry())
  await waitFor(() => expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 1 }))
})

it('retains counts and in-flight reads when only the member order changes', async () => {
  const second = { ...provider, id: 'b' }
  const providers = [provider, second]
  const members = [...targets, { providerId: second.id, model: 'Model' }]
  let finishSecond!: (value: AIProvider) => void
  mockHydrate.mockImplementation((id: string) => id === second.id
    ? new Promise<AIProvider>(resolve => { finishSecond = resolve }) : Promise.resolve(keyed))
  const view = await renderHook(({ routes }: { routes: ModelRouteTarget[] }) => useRoutingCredentialCounts(providers, routes),
    { initialProps: { routes: members } })
  await waitFor(() => expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 1 }))
  const pending = mockHydrate.mock.calls.find(([id]) => id === second.id)![1].signal as AbortSignal

  await view.rerender({ routes: [...members].reverse() })

  expect(mockHydrate).toHaveBeenCalledTimes(2)
  expect(pending.aborted).toBe(false)
  expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 1 })
  await act(() => finishSecond({ ...keyed, id: second.id }))
  expect(view.result.current.counts.b).toEqual({ status: 'ready', count: 1 })
})

it('recalculates the count when the same connection targets a different model', async () => {
  mockHydrate.mockResolvedValue(keyed)
  const providers = [provider]
  const view = await renderHook(({ routes }: { routes: ModelRouteTarget[] }) => useRoutingCredentialCounts(providers, routes),
    { initialProps: { routes: targets } })
  await waitFor(() => expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 1 }))

  await view.rerender({ routes: [{ providerId: 'a', model: 'Other' }] })

  await waitFor(() => expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 0 }))
  expect(mockHydrate).toHaveBeenCalledTimes(2)
})

it('discards a stale read after the connection changes and aborts on unmount', async () => {
  let resolve!: (value: AIProvider) => void
  mockHydrate.mockImplementationOnce(() => new Promise<AIProvider>(yes => { resolve = yes })).mockResolvedValue({ ...keyed, credentialGroups: [{ ...keyed.credentialGroups[0], enabled: false }] })
  const view = await renderHook(({ providers }: { providers: AIProvider[] }) => useRoutingCredentialCounts(providers, targets), { initialProps: { providers: [provider] } })
  const oldSignal = mockHydrate.mock.calls[0][1].signal as AbortSignal
  await view.rerender({ providers: [{ ...provider, enabled: false }] })
  expect(oldSignal.aborted).toBe(true)
  await waitFor(() => expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 0 }))
  await act(async () => { resolve(keyed); await Promise.resolve() })
  expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 0 })
  const signal = mockHydrate.mock.calls[1][1].signal as AbortSignal
  await view.unmount()
  expect(signal.aborted).toBe(true)
})

it.each(['success', 'failure'] as const)('isolates a late %s after a key change and releases only the current subscriptions', async outcome => {
  let finish!: (value: AIProvider) => void
  let fail!: (error: Error) => void
  mockHydrate.mockImplementationOnce(() => new Promise<AIProvider>((resolve, reject) => { finish = resolve; fail = reject }))
    .mockResolvedValue({ ...keyed, credentialGroups: [{ ...keyed.credentialGroups[0], apiKey: '' }] })
  const providers = [provider]
  const view = await renderHook(() => useRoutingCredentialCounts(providers, targets))
  const oldSignal = mockHydrate.mock.calls[0][1].signal as AbortSignal
  expect([...mockCredentialListeners.keys()]).toEqual([provider.id])

  await act(() => { for (const listener of [...mockCredentialListeners.get(provider.id)!]) listener() })

  expect(oldSignal.aborted).toBe(true)
  await waitFor(() => expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 0 }))
  await act(() => outcome === 'success' ? finish(keyed) : fail(new Error('Synthetic stale read failure')))
  expect(view.result.current.counts.a).toEqual({ status: 'ready', count: 0 })
  expect(mockHydrate).toHaveBeenCalledTimes(2)
  expect(mockCredentialListeners.get(provider.id)?.size).toBe(1)

  const currentSignal = mockHydrate.mock.calls[1][1].signal as AbortSignal
  await view.unmount()
  expect(currentSignal.aborted).toBe(true)
  expect(mockCredentialListeners.size).toBe(0)
})

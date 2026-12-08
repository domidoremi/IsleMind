import { act, renderHook, waitFor } from '@testing-library/react-native'
import type { TFunction } from 'i18next'

import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { ProviderSelectionOptions } from '@/store/settingsStore'
import { resolveConversationHealth, type ConversationHealth } from './conversationHealth'
import { useChatWorkspaceProviderHealthState } from './chatWorkspaceProviderHealthState'

jest.mock('./conversationHealth', () => ({ resolveConversationHealth: jest.fn() }))
jest.mock('./chatModelSelection', () => ({ MODEL_QUICK_OPTION_PROVIDER_LIMIT: 24, getPolicyAllowedProviderModels: () => ['shared'] }))

const resolveHealth = jest.mocked(resolveConversationHealth)
const mockCredentialListeners = new Map<string, Set<() => void>>()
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
const good: ConversationHealth = { code: null, title: '', description: '', inheritedExpired: false, providerId: 'a' }
const bad: ConversationHealth = { ...good, code: 'disabled_provider', providerId: 'b' }
const providers: AIProvider[] = [
  { id: 'b', type: 'openai', name: 'B', enabled: false, apiKey: '', models: ['shared'] },
  { id: 'a', type: 'openai', name: 'A', enabled: true, apiKey: '', models: ['shared'] },
]
const conversation = { id: 'owned-hook-chat', providerId: 'b', model: 'shared', providerModelMode: 'manual',
  routingPlan: { schema: 'islemind.model-routing-plan.v1', id: 'owned-hook-group', name: 'Owned hook group',
    mode: 'group', primary: { providerId: 'b', model: 'shared' }, crossProvider: 'ask',
    group: { model: 'shared', strategy: 'priority', members: providers.map(provider => ({ providerId: provider.id, model: 'shared' })) } },
} as Conversation
const options = { active: true, conversationId: conversation.id, runtimeConversation: conversation,
  providers, provider: providers[0], hydrateProviderKey: async () => null, modelAccessSettings: {}, t: ((key: string) => key) as TFunction }

beforeEach(() => { resolveHealth.mockReset(); mockCredentialListeners.clear() })

function notifyCredentialChange(providerId: string) {
  for (const listener of [...(mockCredentialListeners.get(providerId) ?? [])]) listener()
}

it('refreshes health when the conversation group changes without changing the selected provider or model', async () => {
  resolveHealth.mockResolvedValueOnce(good).mockResolvedValueOnce(bad)
  const { result, rerender } = await renderHook((props: Parameters<typeof useChatWorkspaceProviderHealthState>[0]) => useChatWorkspaceProviderHealthState(props), { initialProps: options })
  await waitFor(() => expect(result.current.providerHealth).toEqual(good))
  await rerender({ ...options, runtimeConversation: { ...conversation,
    routingPlan: { ...conversation.routingPlan!, group: { ...conversation.routingPlan!.group!, members: [conversation.routingPlan!.primary] } } } })
  await waitFor(() => expect(result.current.providerHealth).toEqual(bad))
  expect(resolveHealth).toHaveBeenCalledTimes(2)
})

it('ignores a delayed result from a replaced group', async () => {
  let completeOld!: (value: ConversationHealth) => void
  resolveHealth.mockImplementationOnce(() => new Promise(resolve => { completeOld = resolve })).mockResolvedValueOnce(bad)
  const { result, rerender } = await renderHook((props: Parameters<typeof useChatWorkspaceProviderHealthState>[0]) => useChatWorkspaceProviderHealthState(props), { initialProps: options })
  await rerender({ ...options, runtimeConversation: { ...conversation, routingPlan: { ...conversation.routingPlan!, mode: 'fixed', group: undefined } } })
  await waitFor(() => expect(result.current.providerHealth).toEqual(bad))
  await act(async () => { completeOld(good) })
  expect(result.current.providerHealth).toEqual(bad)
})

it('rechecks when another saved group member is disabled', async () => {
  resolveHealth.mockResolvedValueOnce(good).mockResolvedValueOnce(bad)
  const { result, rerender } = await renderHook((props: Parameters<typeof useChatWorkspaceProviderHealthState>[0]) => useChatWorkspaceProviderHealthState(props), { initialProps: options })
  await waitFor(() => expect(result.current.providerHealth).toEqual(good))
  await rerender({ ...options, providers: [providers[0], { ...providers[1], enabled: false }] })
  await waitFor(() => expect(result.current.providerHealth).toEqual(bad))
})

it.each(['success', 'failure'] as const)('isolates a late %s after a member key changes', async outcome => {
  let completeOld!: (value: ConversationHealth) => void
  let failOld!: (reason: Error) => void
  resolveHealth.mockImplementationOnce(() => new Promise((resolve, reject) => { completeOld = resolve; failOld = reject }))
    .mockResolvedValueOnce(bad)
  const view = await renderHook(() => useChatWorkspaceProviderHealthState(options))

  await act(() => notifyCredentialChange('a'))

  await waitFor(() => expect(view.result.current.providerHealth).toEqual(bad))
  await act(() => outcome === 'success' ? completeOld(good) : failOld(new Error('Synthetic old key read failure')))
  expect(view.result.current.providerHealth).toEqual(bad)
  expect(resolveHealth).toHaveBeenCalledTimes(2)
  expect([...mockCredentialListeners.keys()].sort()).toEqual(['a', 'b'])
  await view.unmount()
  expect(mockCredentialListeners.size).toBe(0)
})

it('clears old health while the replacement read is pending and aborts old and unmounted reads', async () => {
  const hydrate = jest.fn<Promise<AIProvider | null>, [string, ProviderSelectionOptions?]>(async () => null)
  const initialProps = { ...options, hydrateProviderKey: hydrate }
  resolveHealth.mockImplementationOnce(async (_conversation, _providers, read) => { await read('a'); return good })
    .mockImplementationOnce(async (_conversation, _providers, read) => { await read('a'); return new Promise<ConversationHealth>(() => undefined) })
  const view = await renderHook(() => useChatWorkspaceProviderHealthState(initialProps))
  await waitFor(() => expect(view.result.current.providerHealth).toEqual(good))
  const firstSignal = hydrate.mock.calls[0][1]?.signal

  await act(() => notifyCredentialChange('a'))

  expect(view.result.current.providerHealth).toBeNull()
  expect(firstSignal?.aborted).toBe(true)
  expect(hydrate).toHaveBeenCalledTimes(2)
  const secondSignal = hydrate.mock.calls[1][1]?.signal
  expect(secondSignal?.aborted).toBe(false)
  await view.unmount()
  expect(secondSignal?.aborted).toBe(true)
  expect(mockCredentialListeners.size).toBe(0)
})

it('releases group listeners on inactivity and reads current health when reactivated', async () => {
  resolveHealth.mockResolvedValueOnce(good).mockResolvedValueOnce(bad)
  const view = await renderHook((props: Parameters<typeof useChatWorkspaceProviderHealthState>[0]) => useChatWorkspaceProviderHealthState(props), { initialProps: options })
  await waitFor(() => expect(view.result.current.providerHealth).toEqual(good))

  await view.rerender({ ...options, active: false })
  expect(mockCredentialListeners.size).toBe(0)
  await act(() => notifyCredentialChange('a'))
  expect(resolveHealth).toHaveBeenCalledTimes(1)

  await view.rerender(options)
  await waitFor(() => expect(view.result.current.providerHealth).toEqual(bad))
  expect([...mockCredentialListeners.keys()].sort()).toEqual(['a', 'b'])
  await view.unmount()
})

it.each(['fixed', 'fallback', 'mismatched group'] as const)('observes only the selected target for a %s plan', async mode => {
  const runtimeConversation = { ...conversation, routingPlan: mode === 'mismatched group'
    ? { ...conversation.routingPlan!, primary: { providerId: 'x', model: 'shared' }, group: { ...conversation.routingPlan!.group!, members: [{ providerId: 'x', model: 'shared' }, { providerId: 'a', model: 'shared' }] } }
    : { ...conversation.routingPlan!, mode, group: undefined, backup: { providerId: 'a', model: 'shared' } } } as Conversation
  resolveHealth.mockResolvedValue(good)
  const view = await renderHook(() => useChatWorkspaceProviderHealthState({ ...options, runtimeConversation }))
  await waitFor(() => expect(view.result.current.providerHealth).toEqual(good))
  expect([...mockCredentialListeners.keys()]).toEqual(['b'])
  await act(() => { notifyCredentialChange('a'); notifyCredentialChange('other') })
  expect(resolveHealth).toHaveBeenCalledTimes(1)
  await view.unmount()
  expect(mockCredentialListeners.size).toBe(0)
})

it.each([null, { ...conversation, providerId: null }, { ...conversation, providerId: 'local-setup' }])(
  'keeps missing and local setup targets free of key subscriptions', async runtimeConversation => {
    resolveHealth.mockResolvedValue(null)
    const view = await renderHook(() => useChatWorkspaceProviderHealthState({ ...options, runtimeConversation }))
    expect(mockCredentialListeners.size).toBe(0)
    await act(() => notifyCredentialChange('a'))
    expect(resolveHealth).toHaveBeenCalledTimes(1)
    await view.unmount()
  },
)

it('reports a current read failure and recovers after the next key change', async () => {
  resolveHealth.mockRejectedValueOnce(new Error('Synthetic current read failure')).mockResolvedValueOnce(good)
  const view = await renderHook(() => useChatWorkspaceProviderHealthState(options))
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: 'unknown', providerId: 'b' }))
  await act(() => notifyCredentialChange('b'))
  await waitFor(() => expect(view.result.current.providerHealth).toEqual(good))
  await view.unmount()
})

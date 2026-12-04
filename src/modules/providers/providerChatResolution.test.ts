import type { AIProvider } from '@/types/providerContracts'
import { createProviderChatResolutionRuntime } from './providerChatResolution'
import { createProviderFallbackCandidateBuilder } from './providerFallbackCandidates'
import { isProviderNetworkBlocked, type ProviderNetworkState } from '@/utils/providerGateway'
import { isProviderModelEnabled } from './providerModelSelection'

describe('preferred Chat route resolution', () => {
  function fixture() {
    const providers: AIProvider[] = ['a', 'b'].map((id) => ({ id, name: id, type: 'openai', enabled: true,
      models: ['one', 'two'], apiKey: `test-${id}`, apiKeySource: { kind: 'primary' },
    }))
    let epoch = 'epoch-1'
    let offline = false
    let network: ProviderNetworkState | undefined
    const unavailable = new Set<string>()
    const coolingDown = new Set<string>()
    const runtime = createProviderChatResolutionRuntime({
      readProviders: async () => providers,
      isOnline: async provider => network ? !isProviderNetworkBlocked(provider, network) : !offline,
      buildCandidates: createProviderFallbackCandidateBuilder({ projectModel: (_provider, model) => ({ deprecated: false, upstreamModel: model, capabilities: ['text'] }) }),
      loadHealthRecords: async () => ({}),
      configurationValid: (provider) => Boolean(provider.apiKey),
      accessAllowed: (provider, model, settings) => isProviderModelEnabled(provider, model) && !settings?.modelBlocklist?.includes(model),
      resolveIdentity: (provider, model, credentialSource) => ({ providerId: provider.id, model, credentialSource, protocolAdapterId: 'openai-chat', endpointVariant: 'native' }),
      getAvailability: async (identity) => ({ scope: { scopeId: `${identity.providerId}:primary`, epoch }, availability: unavailable.has(`${identity.providerId}:${identity.model}`) ? 'unavailable' : 'unknown' }),
      healthAllows: async (identity) => !coolingDown.has(`${identity.providerId}:${identity.model}`),
    })
    return { runtime, providers, unavailable, coolingDown, setEpoch: (value: string) => { epoch = value },
      setOffline: () => { offline = true }, setNetwork: (value: ProviderNetworkState) => { network = value } }
  }
  const preferred = { providerId: 'a', model: 'one' }
  const request = () => ({ preferred, signal: new AbortController().signal, requiredCapabilities: ['text'] })

  it('rejects unselected models and invalidates a saved admission when its model is deselected', async () => {
    const f = fixture()
    f.providers[0].enabledModels = ['one']
    const input = { ...request(), allowFallback: false }
    const admitted = await f.runtime.resolvePreferred(input)
    expect(admitted.kind).toBe('ready')
    if (admitted.kind !== 'ready') throw Error('Expected enabled model')
    f.providers[0].enabledModels = []
    expect(await f.runtime.revalidate(admitted.selection.constraint, input)).toBeUndefined()
    expect(await f.runtime.resolvePreferred(input)).toEqual({ kind: 'blocked', reason: 'policy_blocked' })
    f.providers[0].enabledModels = ['two']
    expect(await f.runtime.resolvePreferred({ ...input, preferred: { providerId: 'a', model: 'two' } })).toMatchObject({ kind: 'ready' })
  })

  it('binds the saved preferred key to admission, retains in-flight identity, and blocks a disabled pool', async () => {
    const f = fixture()
    f.providers[0].credentialGroups = [
      { id: 'first', label: 'First', enabled: true, apiKey: 'first-key', availableModels: ['one'] },
      { id: 'preferred', label: 'Preferred', enabled: true, apiKey: 'preferred-key', availableModels: ['one'] },
    ]
    f.providers[0].credentialSelection = { strategy: 'balanced', preferredGroupId: 'preferred' }
    const input = { ...request(), allowFallback: false }
    const admitted = await f.runtime.resolvePreferred(input)
    expect(admitted.kind).toBe('ready')
    if (admitted.kind !== 'ready') throw Error('Expected a selected key')
    expect(admitted.selection.constraint.identity.credentialSource).toEqual({ kind: 'group', groupId: 'preferred' })
    f.providers[0].credentialSelection = { strategy: 'balanced', preferredGroupId: 'first' }
    const stillBound = await f.runtime.revalidate(admitted.selection.constraint, input)
    expect(stillBound?.provider.apiKey).toBe('preferred-key')
    const next = await f.runtime.resolvePreferred(input)
    expect(next.kind === 'ready' && next.selection.provider.apiKey).toBe('first-key')
    f.providers[0].credentialGroups.forEach(group => { group.enabled = false })
    expect(await f.runtime.revalidate(admitted.selection.constraint, input)).toBeUndefined()
    expect(await f.runtime.resolvePreferred(input)).toEqual({ kind: 'blocked', reason: 'missing_key' })
  })

  it('reports a pinned model unavailable after its saved key is replaced', async () => {
    const f = fixture()
    const provider = f.providers[0]
    provider.apiKey = ''
    const group = { id: 'key', label: 'Key', enabled: true, apiKey: 'old-key', availableModels: ['one'] }
    provider.credentialGroups = [group]
    const input = { ...request(), allowFallback: false }
    expect(await f.runtime.resolvePreferred(input)).toMatchObject({ kind: 'ready' })

    provider.credentialGroups = [{ ...group, apiKey: 'replacement-key', availableModels: [], invalidatedCatalogModels: ['one'] }]
    expect(await f.runtime.resolvePreferred(input)).toEqual({ kind: 'blocked', reason: 'model_unavailable' })
    expect(await f.runtime.resolvePreferred({ ...input, targetCredentialGroupId: 'key' }))
      .toEqual({ kind: 'blocked', reason: 'model_unavailable' })
    const confirmFallback = jest.fn(async () => true)
    expect(await f.runtime.resolvePreferred({ ...request(), confirmFallback }))
      .toEqual({ kind: 'blocked', reason: 'model_unavailable' })
    expect(confirmFallback).not.toHaveBeenCalled()

    expect(await f.runtime.resolvePreferred({ ...input, targetCredentialGroupId: 'absent' }))
      .toEqual({ kind: 'blocked', reason: 'missing_key' })
    expect(await f.runtime.resolvePreferred({ ...input, settings: { modelBlocklist: ['one'] } }))
      .toEqual({ kind: 'blocked', reason: 'policy_blocked' })
    provider.credentialGroups[0].apiKey = ''
    expect(await f.runtime.resolvePreferred(input)).toEqual({ kind: 'blocked', reason: 'missing_key' })
    provider.enabled = false
    expect(await f.runtime.resolvePreferred(input)).toEqual({ kind: 'blocked', reason: 'disabled_provider' })
  })

  it('admits and revalidates a LAN model without internet, then blocks it when the network disconnects', async () => {
    const f = fixture()
    f.providers[0].baseUrl = 'http://192.168.1.2:3425/v1'
    f.setNetwork({ isConnected: true, isInternetReachable: false })
    const first = await f.runtime.resolvePreferred(request())
    expect(first.kind).toBe('ready')
    if (first.kind !== 'ready') throw Error('LAN selection was blocked')
    expect(await f.runtime.revalidate(first.selection.constraint, request())).toBeDefined()
    f.setNetwork({ isConnected: false, isInternetReachable: false })
    expect(await f.runtime.revalidate(first.selection.constraint, request())).toBeUndefined()
  })

  it('filters unreachable cloud fallback candidates before selecting a reachable LAN connection', async () => {
    const f = fixture()
    f.providers[0].enabled = false
    f.providers[1].baseUrl = 'https://api.example.com/v1'
    f.providers.push({ ...f.providers[1], id: 'lan', name: 'LAN', baseUrl: 'http://10.0.0.2:3425/v1' })
    f.setNetwork({ isConnected: true, isInternetReachable: false })
    const result = await f.runtime.resolveFallback({ ...request(), original: preferred, trigger: 'model_unavailable',
      confirmFallback: async () => true })
    expect(result.selection?.provider.id).toBe('lan')
  })

  it('honors a saved LAN backup on a connected network without internet', async () => {
    const f = fixture()
    f.providers[0].baseUrl = 'https://api.example.com/v1'
    f.providers[1].baseUrl = 'http://192.168.1.2:3425/v1'
    f.setNetwork({ isConnected: true, isInternetReachable: false })
    const routingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'lan-backup', name: 'LAN backup',
      mode: 'fallback', primary: preferred, backup: { providerId: 'b', model: 'two' }, crossProvider: 'ask' } as const
    const confirmFallback = jest.fn(async () => true)
    const input = { ...request(), routingPlan, confirmFallback }
    const result = await f.runtime.resolvePreferred(input)
    expect(result).toMatchObject({ kind: 'ready', selection: { provider: { id: 'b' }, model: 'two', constraint: { fallbackUsed: true } } })
    expect(confirmFallback).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'b', model: 'two' }), input.signal)

    confirmFallback.mockResolvedValueOnce(false)
    expect(await f.runtime.resolvePreferred(input)).toEqual({ kind: 'blocked', reason: 'confirmation_declined' })

    confirmFallback.mockClear()
    expect(await f.runtime.resolvePreferred({ ...input, allowFallback: false })).toEqual({ kind: 'blocked', reason: 'offline' })
    expect(await f.runtime.resolvePreferred({ ...input, routingPlan: { ...routingPlan, mode: 'fixed' } })).toEqual({ kind: 'blocked', reason: 'offline' })
    f.setNetwork({ isConnected: false, isInternetReachable: false })
    expect(await f.runtime.resolvePreferred(input)).toEqual({ kind: 'blocked', reason: 'offline' })
    expect(confirmFallback).not.toHaveBeenCalled()

    f.setNetwork({ isConnected: true, isInternetReachable: true })
    expect(await f.runtime.resolvePreferred(input)).toMatchObject({ kind: 'ready', selection: { provider: { id: 'a' }, constraint: { fallbackUsed: false } } })
    expect(confirmFallback).not.toHaveBeenCalled()
  })

  it.each([
    ['network only', 'offline'],
    ['network and credential', 'candidate_changed'],
    ['network and endpoint', 'candidate_changed'],
  ] as const)('reports %s changes during LAN backup confirmation without retaining consent', async (change, reason) => {
    const f = fixture()
    f.providers[0].baseUrl = 'https://api.example.com/v1'
    f.providers[1].baseUrl = 'http://192.168.1.2:3425/v1'
    f.setNetwork({ isConnected: true, isInternetReachable: false })
    const routingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'lan-backup', name: 'LAN backup',
      mode: 'fallback', primary: preferred, backup: { providerId: 'b', model: 'two' }, crossProvider: 'ask' } as const
    const confirmFallback = jest.fn(async () => true).mockImplementationOnce(async () => {
      f.setNetwork({ isConnected: false, isInternetReachable: false })
      if (change === 'network and credential') f.providers[1].apiKey = 'rotated-fixture-key'
      if (change === 'network and endpoint') f.providers[1].baseUrl = 'http://192.168.1.3:3425/v1'
      return true
    })
    const input = { ...request(), routingPlan, confirmFallback }
    expect(await f.runtime.resolvePreferred(input)).toEqual({ kind: 'blocked', reason })
    expect(confirmFallback).toHaveBeenCalledTimes(1)

    f.setNetwork({ isConnected: true, isInternetReachable: false })
    expect(await f.runtime.resolvePreferred(input)).toMatchObject({ kind: 'ready', selection: { provider: { id: 'b' } } })
    expect(confirmFallback).toHaveBeenCalledTimes(2)
  })

  it('admits unknown under existing policy and reconsiders preferred every independent turn', async () => {
    const f = fixture()
    const first = await f.runtime.resolvePreferred(request())
    expect(first.kind === 'ready' && first.selection.model).toBe('one')
    f.unavailable.add('a:one')
    const fallback = await f.runtime.resolvePreferred(request())
    expect(fallback.kind === 'ready' && fallback.selection.model).toBe('two')
    expect(fallback.kind === 'ready' && fallback.selection.constraint.fallbackUsed).toBe(true)
    f.unavailable.clear()
    const recovered = await f.runtime.resolvePreferred(request())
    expect(recovered.kind === 'ready' && recovered.selection.model).toBe('one')
    expect(preferred).toEqual({ providerId: 'a', model: 'one' })
  })

  it('distinguishes cooldown from model availability and restores the preferred route after recovery', async () => {
    const f = fixture()
    const before = JSON.stringify(f.providers)
    f.coolingDown.add('a:one')
    for (let retry = 0; retry < 2; retry++) {
      expect(await f.runtime.resolvePreferred({ ...request(), allowFallback: false }))
        .toEqual({ kind: 'blocked', reason: 'provider_cooldown' })
    }
    expect(f.unavailable.size).toBe(0)
    expect(JSON.stringify(f.providers)).toBe(before)
    f.coolingDown.clear()
    const recovered = await f.runtime.resolvePreferred(request())
    expect(recovered.kind === 'ready' && recovered.selection.model).toBe('one')
    expect(recovered.kind === 'ready' && recovered.selection.constraint.fallbackUsed).toBe(false)
    expect(preferred).toEqual({ providerId: 'a', model: 'one' })
  })

  it('keeps cooldown fallback bounded by the existing same-provider and consent policy', async () => {
    const f = fixture()
    f.coolingDown.add('a:one')
    const same = await f.runtime.resolveFallback({ ...request(), original: preferred, trigger: 'provider_cooldown' })
    expect(same.decision.trigger).toBe('provider_cooldown')
    expect(same.selection?.model).toBe('two')
    expect(same.selection?.provider.id).toBe('a')
    f.coolingDown.add('a:two')
    const confirmFallback = jest.fn(async () => false)
    expect(await f.runtime.resolvePreferred({ ...request(), confirmFallback }))
      .toEqual({ kind: 'blocked', reason: 'confirmation_declined' })
    expect(confirmFallback).toHaveBeenCalledTimes(1)
    expect((await f.runtime.resolvePreferred({ ...request(), allowFallback: false })).kind).toBe('blocked')
  })

  it('asks before leaving a disabled or deleted provider, and declining never dispatches', async () => {
    for (const deleted of [false, true]) {
      const f = fixture()
      if (deleted) f.providers.shift(); else f.providers[0].enabled = false
      let calls = 0
      const denied = await f.runtime.resolvePreferred({ ...request(), confirmFallback: async () => { calls++; return false } })
      expect(denied.kind).toBe('blocked')
      expect(calls).toBe(1)
      const approved = await f.runtime.resolvePreferred({ ...request(), confirmFallback: async () => true })
      expect(approved.kind === 'ready' && approved.selection.provider.id).toBe('b')
    }
  })

  it('revalidates scope, candidate, access and cancellation after confirmation', async () => {
    for (const change of ['epoch', 'model', 'key', 'policy', 'abort'] as const) {
      const f = fixture(); f.providers[0].enabled = false
      const controller = new AbortController()
      const settings = { modelBlocklist: [] as string[] }
      const result = await f.runtime.resolvePreferred({ ...request(), settings, signal: controller.signal, confirmFallback: async () => {
        if (change === 'epoch') f.setEpoch('epoch-2')
        if (change === 'model') f.providers[1].models = ['changed']
        if (change === 'key') f.providers[1].apiKey = ''
        if (change === 'policy') settings.modelBlocklist = ['one', 'two']
        if (change === 'abort') controller.abort()
        return true
      } })
      expect(result.kind).not.toBe('ready')
    }
  })

  it('respects single-target, offline, capability and strict credential constraints', async () => {
    const f = fixture(); f.unavailable.add('a:one')
    expect((await f.runtime.resolvePreferred({ ...request(), allowFallback: false })).kind).toBe('blocked')
    expect((await f.runtime.resolvePreferred({ ...request(), requiredCapabilities: ['image'] })).kind).toBe('blocked')
    expect((await f.runtime.resolvePreferred({ ...request(), targetCredentialGroupId: 'missing' })).kind).toBe('blocked')
    f.setOffline()
    expect((await f.runtime.resolvePreferred(request())).kind).toBe('blocked')
  })

  it('never grants a second fallback budget or replays bound continuation', async () => {
    const f = fixture()
    for (const constraints of [{ fallbackUsed: true }, { continuationBound: true }, { streamStarted: true }]) {
      const result = await f.runtime.resolveFallback({ ...request(), original: preferred, trigger: 'timeout', ...constraints })
      expect(result.selection).toBeUndefined()
    }
    const incompatible = await f.runtime.resolveFallback({ ...request(), original: preferred, trigger: 'timeout',
      requiredProtocolAdapterId: 'anthropic' })
    expect(incompatible.selection).toBeUndefined()
  })

  it('keeps the same-provider-first decision without loosening caller policy', async () => {
    const f = fixture(); f.unavailable.add('a:one')
    const input = { ...request(), original: preferred, trigger: 'timeout' as const }
    const same = await f.runtime.resolveFallback(input)
    expect(same.selection?.provider.id).toBe('a')
    expect(same.decision.mode).toBe('same-provider')
    expect(same.decision.rejectedCandidates.some((candidate) => candidate.providerId === 'b'
      && candidate.reason === 'cross_provider_disallowed')).toBe(true)
    for (const policy of [
      { mode: 'off' as const }, { explicitModelLock: true },
      { mode: 'approved-providers' as const }, { mode: 'auto-safe' as const, approvedProviderIds: [] },
      { mode: 'same-provider' as const, approvedProviderIds: ['b'] },
    ]) expect((await f.runtime.resolveFallback({ ...input, policy })).selection).toBeUndefined()
  })

  it('does not transfer pending confirmation to a newly eligible candidate', async () => {
    const f = fixture(); f.providers[0].enabled = false
    const result = await f.runtime.resolvePreferred({ ...request(), confirmFallback: async () => {
      f.providers[0].enabled = true
      return true
    } })
    expect(result.kind).toBe('blocked')
    expect(result.kind === 'blocked' && result.reason).toBe('candidate_changed')
  })
})

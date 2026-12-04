import { isModelRoutingPlanTarget, normalizeModelRoutingPlan, type ModelRoutingPlan } from '@/core/modelRoutingPlan'
import type { AIProvider } from '@/types/providerContracts'
import { createProviderChatResolutionRuntime } from './providerChatResolution'
import { createProviderFallbackCandidateBuilder } from './providerFallbackCandidates'
import { createProviderHealthRecord, indexProviderHealthRecords, recordProviderFailure, recordProviderSuccess, type ProviderHealthRecord } from './providerHealth'
import { isProviderModelEnabled } from './providerModelSelection'
import { resolveProviderModelAlias } from '@/utils/providerModels'

const plan: ModelRoutingPlan = {
  schema: 'islemind.model-routing-plan.v1', id: 'shared-model', name: 'Shared model', mode: 'group',
  primary: { providerId: 'a', model: 'same-model' }, crossProvider: 'allow',
  group: { model: 'same-model', strategy: 'round-robin', members: [
    { providerId: 'a', model: 'same-model' }, { providerId: 'b', model: 'alias' }, { providerId: 'c', model: 'same-model' },
  ] },
}

function fixture() {
  const providers: AIProvider[] = ['a', 'b', 'c', 'unlisted'].map(id => ({ id, name: id, type: 'openai', enabled: true,
    apiKey: '', models: ['same-model'], enabledModels: [id === 'b' ? 'alias' : 'same-model'],
    ...(id === 'b' ? { modelAliases: [{ alias: 'alias', model: 'same-model' }] } : {}),
    credentialGroups: [1, 2].map(index => ({ id: `${id}-${index}`, label: `Key ${index}`, enabled: true,
      apiKey: `fixture-${id}-${index}`, availableModels: ['same-model'] })),
  }))
  const health: ProviderHealthRecord[] = []
  const unavailable = new Set<string>()
  const runtime = createProviderChatResolutionRuntime({
    readProviders: async () => providers, isOnline: async () => true,
    buildCandidates: createProviderFallbackCandidateBuilder({ projectModel: (provider, model) => ({
      deprecated: false, upstreamModel: resolveProviderModelAlias(provider, model), capabilities: ['text'],
    }) }),
    loadHealthRecords: async () => indexProviderHealthRecords(health), configurationValid: () => true,
    accessAllowed: (provider, model, settings) => isProviderModelEnabled(provider, model) && !settings?.modelBlocklist?.includes(model),
    resolveIdentity: (provider, model, credentialSource) => ({ providerId: provider.id, model: resolveProviderModelAlias(provider, model),
      credentialSource, protocolAdapterId: 'openai-chat', endpointVariant: 'native' }),
    getAvailability: async identity => ({ scope: { scopeId: identity.providerId, epoch: 'epoch' },
      availability: unavailable.has(identity.providerId) || (identity.credentialSource.kind === 'group' && unavailable.has(identity.credentialSource.groupId))
        ? 'unavailable' : 'unknown' }),
    healthAllows: async () => true,
  })
  const request = (routingPlan: ModelRoutingPlan = structuredClone(plan)) => ({ preferred: routingPlan.primary, routingPlan, signal: new AbortController().signal })
  return { providers, health, unavailable, runtime, request }
}

it('copies only bounded group identities and accepts a surviving member as the conversation preference', () => {
  const normalized = normalizeModelRoutingPlan({ ...plan, group: { ...plan.group, token: 'must-not-survive', members: plan.group!.members.map(member => ({ ...member, apiKey: 'secret' })) } })!
  expect(normalized).toEqual(plan)
  expect(normalized.group!.members).not.toBe(plan.group!.members)
  expect(isModelRoutingPlanTarget(normalized, { providerId: 'b', model: 'alias' })).toBe(true)
  expect(isModelRoutingPlanTarget(normalized, { providerId: 'unlisted', model: 'same-model' })).toBe(false)
  for (const group of [{ ...plan.group, members: [] }, { ...plan.group, strategy: 'random' },
    { ...plan.group, members: [plan.primary, plan.primary] }, { ...plan.group, model: ' ' },
    { ...plan.group, members: Array.from({ length: 65 }, (_, index) => ({ providerId: String(index), model: 'same-model' })) }]) {
    expect(normalizeModelRoutingPlan({ ...plan, group })).toBeUndefined()
  }
})

it('allocates concurrent requests in order and revalidates the actual alias without advancing rotation', async () => {
  const f = fixture()
  const results = await Promise.all(Array.from({ length: 6 }, () => f.runtime.resolvePreferred(f.request())))
  expect(results.map(result => result.kind === 'ready' && result.selection.provider.id)).toEqual(['a', 'b', 'c', 'a', 'b', 'c'])
  const second = results[1]
  if (second.kind !== 'ready') throw Error('blocked')
  expect(second.selection).toMatchObject({ model: 'alias', constraint: { requestedModel: 'alias', fallbackUsed: false, identity: { model: 'same-model' } } })
  expect((await f.runtime.revalidate(second.selection.constraint, f.request()))?.model).toBe('alias')
  const next = await f.runtime.resolvePreferred(f.request())
  expect(next.kind === 'ready' && next.selection.provider.id).toBe('a')
})

it('honors member order and each connection’s preferred key', async () => {
  const f = fixture()
  f.providers[0].credentialSelection = { strategy: 'balanced', preferredGroupId: 'a-2' }
  const priority = { ...plan, group: { ...plan.group!, strategy: 'priority' as const } }
  const first = await f.runtime.resolvePreferred(f.request(priority))
  expect(first.kind === 'ready' && first.selection.constraint.identity.credentialSource).toEqual({ kind: 'group', groupId: 'a-2' })
  f.providers[0].credentialGroups!.forEach(key => { key.enabled = false })
  const second = await f.runtime.resolvePreferred(f.request(priority))
  expect(second.kind === 'ready' && second.selection.provider.id).toBe('b')
})

it('ranks healthy members above unknown members without treating unrelated providers as group members', async () => {
  const f = fixture()
  f.health.push({ ...createProviderHealthRecord({ providerId: 'b', model: 'same-model', credentialGroupId: 'b-1' }), status: 'healthy', successes: 10, averageLatencyMs: 50 })
  const result = await f.runtime.resolvePreferred(f.request({ ...plan, group: { ...plan.group!, strategy: 'health-first' } }))
  expect(result.kind === 'ready' && result.selection.provider.id).toBe('b')
})

it('skips disabled, unselected and retargeted members while preserving the saved membership', async () => {
  const f = fixture()
  f.providers[0].enabled = false
  f.providers[1].modelAliases![0].model = 'different-model'
  const result = await f.runtime.resolvePreferred(f.request())
  expect(result.kind === 'ready' && result.selection.provider.id).toBe('c')
  f.providers[2].enabledModels = []
  expect((await f.runtime.resolvePreferred(f.request())).kind).toBe('blocked')
  expect(f.request().routingPlan.group!.members).toHaveLength(3)
})

it('keeps an explicit key target on its provider and rejects missing key targets', async () => {
  const f = fixture()
  for (let i = 0; i < 3; i++) {
    const result = await f.runtime.resolvePreferred({ ...f.request(), targetCredentialGroupId: 'a-2' })
    expect(result.kind === 'ready' && result.selection.constraint.identity).toMatchObject({ providerId: 'a', credentialSource: { groupId: 'a-2' } })
  }
  expect((await f.runtime.resolvePreferred({ ...f.request(), targetCredentialGroupId: 'b-1' })).kind).toBe('blocked')
})

it('rotates across admitted members when an earlier member is unavailable', async () => {
  const f = fixture(); f.unavailable.add('a')
  const selected = []
  for (let index = 0; index < 4; index++) {
    const result = await f.runtime.resolvePreferred(f.request())
    selected.push(result.kind === 'ready' && result.selection.provider.id)
  }
  expect(selected).toEqual(['b', 'c', 'b', 'c'])
})

it('skips a cooled-down preferred key while retaining the healthy key on that member', async () => {
  const f = fixture()
  f.providers[0].credentialSelection = { strategy: 'balanced', preferredGroupId: 'a-1' }
  f.health.push({ ...createProviderHealthRecord({ providerId: 'a', model: 'same-model', credentialGroupId: 'a-1' }),
    status: 'cooldown', cooldownUntilMs: Date.now() + 60_000 })
  const result = await f.runtime.resolvePreferred(f.request({ ...plan, group: { ...plan.group!, strategy: 'priority' } }))
  expect(result.kind === 'ready' && result.selection.constraint.identity).toMatchObject({ providerId: 'a', credentialSource: { groupId: 'a-2' } })
})

it.each(['initial', 'fallback'] as const)('ignores health from an old upstream model ID now used as an alias during %s routing', async phase => {
  const f = fixture()
  f.providers[1].credentialSelection = { strategy: 'balanced', preferredGroupId: 'b-1' }
  const routingPlan: ModelRoutingPlan = { ...plan, crossProvider: 'ask',
    group: { ...plan.group!, strategy: 'priority', members: plan.group!.members.slice(0, 2) } }
  const input = f.request(routingPlan)
  const coolKey = (model: string) => f.health.push(recordProviderFailure(undefined, {
    key: { providerId: 'b', model, credentialGroupId: 'b-1' }, trigger: 'rate_limited', nowMs: Date.now(),
  }))
  coolKey('alias')
  const choose = async (confirmFallback: NonNullable<Parameters<typeof f.runtime.resolveFallback>[0]['confirmFallback']>) => {
    if (phase === 'initial') {
      const result = await f.runtime.resolvePreferred({ ...input, confirmFallback })
      return result.kind === 'ready' ? result.selection : undefined
    }
    return (await f.runtime.resolveFallback({ ...input, original: { ...input.preferred,
      credentialSource: { kind: 'group', groupId: 'a-1' } }, trigger: 'rate_limited', confirmFallback })).selection
  }
  f.providers[0].enabled = false
  const confirmFallback = jest.fn(async () => true)

  const selection = await choose(confirmFallback)

  const preferredIdentity = { providerId: 'b', model: 'same-model', credentialSource: { kind: 'group', groupId: 'b-1' } }
  expect(confirmFallback).toHaveBeenCalledTimes(1)
  expect(confirmFallback).toHaveBeenCalledWith(expect.objectContaining(preferredIdentity), input.signal)
  expect(selection).toMatchObject({ model: 'alias', constraint: { identity: preferredIdentity } })
  coolKey('same-model')
  confirmFallback.mockClear()
  const alternate = await choose(confirmFallback)
  const alternateIdentity = { ...preferredIdentity, credentialSource: { kind: 'group', groupId: 'b-2' } }
  expect(confirmFallback).toHaveBeenCalledTimes(1)
  expect(confirmFallback).toHaveBeenCalledWith(expect.objectContaining(alternateIdentity), input.signal)
  expect(alternate).toMatchObject({ model: 'alias', constraint: { identity: alternateIdentity } })
})

it('does not turn denied cross-provider restrictions into group authorization', async () => {
  for (const policy of [{ mode: 'off' as const }, { mode: 'same-provider' as const }, { mode: 'approved-providers' as const, approvedProviderIds: [] }, { explicitModelLock: true }]) {
    const f = fixture(); f.providers[0].enabled = false
    expect((await f.runtime.resolvePreferred({ ...f.request(), policy })).kind).toBe('blocked')
  }
  const f = fixture(); f.providers[0].enabled = false
  expect((await f.runtime.resolvePreferred({ ...f.request(), allowFallback: false })).kind).toBe('blocked')
})

it('asks for the exact selected member and retains the fallback budget after an ordinary allocation', async () => {
  const f = fixture(); f.providers[0].enabled = false
  const confirmFallback = jest.fn(async () => true)
  const result = await f.runtime.resolvePreferred({ ...f.request({ ...plan, crossProvider: 'ask' }), confirmFallback })
  expect(confirmFallback).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'b', model: 'same-model', credentialSource: { kind: 'group', groupId: 'b-1' } }), expect.anything())
  expect(result.kind === 'ready' && result.selection.constraint.fallbackUsed).toBe(false)
  const denied = await f.runtime.resolvePreferred({ ...f.request({ ...plan, crossProvider: 'ask' }), confirmFallback: async () => false })
  expect(denied).toMatchObject({ kind: 'blocked', reason: 'confirmation_declined' })
})

it.each(['key', 'alias', 'plan', 'cancel'] as const)('rejects %s changes while awaiting member consent', async change => {
  const f = fixture(); f.providers[0].enabled = false
  const mutable = structuredClone({ ...plan, crossProvider: 'ask' as const })
  const controller = new AbortController()
  const result = await f.runtime.resolvePreferred({ ...f.request(mutable), signal: controller.signal, confirmFallback: async () => {
    if (change === 'key') f.providers[1].credentialGroups![0].apiKey = 'changed-key'
    if (change === 'alias') f.providers[1].modelAliases![0].model = 'changed-model'
    if (change === 'plan') mutable.group!.members.pop()
    if (change === 'cancel') controller.abort()
    return true
  } })
  expect(result.kind).toBe(change === 'cancel' ? 'cancelled' : 'blocked')
})

it.each(['ask', 'same-provider'] as const)('tries another key on the original connection before spending the %s fallback budget elsewhere', async mode => {
  const f = fixture()
  const originalProvider = f.providers[0]
  originalProvider.credentialGroups!.push({ ...originalProvider.credentialGroups![0], id: 'a-3' })
  for (const id of ['d', 'e', 'f', 'g', 'h']) f.providers.push({ ...f.providers[2], id })
  const request = f.request({ ...plan, crossProvider: 'ask', group: { ...plan.group!, strategy: 'priority', members: [
    ...plan.group!.members, ...['d', 'e', 'f', 'g', 'h'].map(providerId => ({ providerId, model: 'same-model' })),
  ] } })
  const first = await f.runtime.resolvePreferred(request)
  if (first.kind !== 'ready') throw Error('blocked')
  expect(first.selection.constraint.identity).toMatchObject({ providerId: 'a', credentialSource: { groupId: 'a-1' } })
  f.unavailable.add('a-2')
  const confirmFallback = jest.fn(async () => false)

  const result = await f.runtime.resolveFallback({ ...request, original: first.selection.constraint.identity, trigger: 'rate_limited',
    ...(mode === 'same-provider' ? { policy: { mode } } : {}), confirmFallback })

  expect(result.selection?.constraint.identity).toMatchObject({ providerId: 'a', credentialSource: { groupId: 'a-3' } })
  expect(confirmFallback).not.toHaveBeenCalled()
})

it.each([
  ['priority', false, 'c'],
  ['priority', true, 'b'],
  ['health-first', false, 'b'],
] as const)('applies %s to cross-connection fallback (first backup unavailable: %s)', async (strategy, unavailable, expected) => {
  const f = fixture()
  f.providers[0].credentialGroups = f.providers[0].credentialGroups!.slice(0, 1)
  const [primary, healthier, earlier] = plan.group!.members
  const request = f.request({ ...plan, crossProvider: 'ask', group: { ...plan.group!, strategy, members: [primary, earlier, healthier] } })
  const first = await f.runtime.resolvePreferred(request)
  if (first.kind !== 'ready' || first.selection.provider.id !== primary.providerId) throw Error('Unexpected primary selection')
  f.health.push({ ...createProviderHealthRecord({ providerId: 'b', model: 'same-model', credentialGroupId: 'b-1' }),
    status: 'healthy', successes: 10, averageLatencyMs: 50 })
  if (unavailable) f.unavailable.add('c')
  else f.unavailable.add('c-1')
  const groupId = expected === 'c' ? 'c-2' : 'b-1'
  const confirmFallback = jest.fn(async () => true)

  const result = await f.runtime.resolveFallback({ ...request, original: first.selection.constraint.identity, trigger: 'rate_limited', confirmFallback })

  const identity = { providerId: expected, model: 'same-model', credentialSource: { kind: 'group', groupId } }
  expect(confirmFallback.mock.calls).toEqual([[expect.objectContaining(identity), request.signal]])
  expect(result.selection).toMatchObject({ provider: { id: expected }, constraint: { fallbackUsed: true, identity } })
})

it.each(['allow', 'ask'] as const)('considers a surviving connection behind eight cooled keys with consent set to %s', async crossProvider => {
  const f = fixture()
  const provider = f.providers[0]
  provider.credentialGroups = Array.from({ length: 8 }, (_, index) => ({
    ...provider.credentialGroups![0], id: `a-${index + 1}`, apiKey: `fixture-a-${index + 1}`,
  }))
  const routingPlan: ModelRoutingPlan = { ...plan, crossProvider,
    group: { ...plan.group!, strategy: 'priority', members: plan.group!.members.slice(0, 2) } }
  const request = f.request(routingPlan)
  const coolKey = (credentialGroupId: string) => f.health.push(recordProviderFailure(undefined, {
    key: { providerId: provider.id, model: routingPlan.group!.model, credentialGroupId }, trigger: 'rate_limited', nowMs: Date.now(),
  }))
  for (const key of provider.credentialGroups.slice(1)) coolKey(key.id)
  const first = await f.runtime.resolvePreferred(request)
  expect(first).toMatchObject({ kind: 'ready', selection: { constraint: { identity: { providerId: 'a', credentialSource: { groupId: 'a-1' } } } } })
  if (first.kind !== 'ready') throw Error('blocked')
  coolKey('a-1')

  const confirmFallback = jest.fn(async () => true)
  const result = await f.runtime.resolveFallback({ ...request, original: first.selection.constraint.identity, trigger: 'rate_limited', confirmFallback })

  expect(result.selection).toMatchObject({ provider: { id: 'b' }, constraint: { fallbackUsed: true, identity: { model: 'same-model' } } })
  expect(confirmFallback).toHaveBeenCalledTimes(crossProvider === 'ask' ? 1 : 0)
  if (crossProvider === 'ask') expect(confirmFallback).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'b', model: 'same-model' }), request.signal)

  const previouslyCooled = f.health[0]
  f.health[0] = recordProviderSuccess(previouslyCooled, { key: previouslyCooled, nowMs: Date.now() })
  confirmFallback.mockClear()
  const recovered = await f.runtime.resolveFallback({ ...request, original: first.selection.constraint.identity, trigger: 'rate_limited', confirmFallback })
  expect(recovered.selection?.constraint.identity).toMatchObject({ providerId: 'a', credentialSource: { groupId: 'a-2' } })
  expect(confirmFallback).not.toHaveBeenCalled()
})

async function priorityGroupFailure() {
  const f = fixture()
  const backup = f.providers[1]
  backup.credentialSelection = { strategy: 'balanced', preferredGroupId: 'b-2' }
  const request = f.request({ ...plan, crossProvider: 'ask',
    group: { ...plan.group!, strategy: 'priority', members: plan.group!.members.slice(0, 2) } })
  const first = await f.runtime.resolvePreferred(request)
  expect(first).toMatchObject({ kind: 'ready', selection: { provider: { id: 'a' } } })
  if (first.kind !== 'ready') throw Error('blocked')

  const cool = (providerId: string, credentialGroupId: string) => f.health.push(recordProviderFailure(undefined, {
    key: { providerId, model: 'same-model', credentialGroupId }, trigger: 'rate_limited', nowMs: Date.now(),
  }))
  cool('a', 'a-1')
  cool('a', 'a-2')
  return { runtime: f.runtime, backup, cool, input: { ...request, original: first.selection.constraint.identity, trigger: 'rate_limited' as const } }
}

it.each([
  ['uses the saved preferred key over a lexically earlier key', false, 'b-2'],
  ['uses the other key when the saved preferred key is cooling down', true, 'b-1'],
] as const)('asks for and binds the exact fallback key: %s', async (_description, cooldown, groupId) => {
  const { runtime, cool, input } = await priorityGroupFailure()
  if (cooldown) cool('b', 'b-2')
  const confirmFallback = jest.fn(async () => true)

  const result = await runtime.resolveFallback({ ...input, confirmFallback })

  const identity = { providerId: 'b', model: 'same-model', credentialSource: { kind: 'group', groupId } }
  expect(confirmFallback).toHaveBeenCalledTimes(1)
  expect(confirmFallback).toHaveBeenCalledWith(expect.objectContaining(identity), input.signal)
  expect(result.selection).toMatchObject({
    provider: { id: 'b', apiKey: `fixture-${groupId}` }, constraint: { fallbackUsed: true, identity },
  })
})

it('asks for and binds the least recently used fallback key when no key is preferred', async () => {
  const { runtime, backup, input } = await priorityGroupFailure()
  backup.credentialSelection = { strategy: 'least-recently-used' }
  const [recentlyUsed, leastRecentlyUsed] = backup.credentialGroups!
  recentlyUsed.lastUsedAt = 2000
  leastRecentlyUsed.lastUsedAt = 1000
  leastRecentlyUsed.failureCount = 1
  const confirmFallback = jest.fn(async () => true)

  const result = await runtime.resolveFallback({ ...input, confirmFallback })

  const identity = { providerId: 'b', model: 'same-model', credentialSource: { kind: 'group', groupId: 'b-2' } }
  expect(confirmFallback).toHaveBeenCalledTimes(1)
  expect(confirmFallback).toHaveBeenCalledWith(expect.objectContaining(identity), input.signal)
  expect(result.selection).toMatchObject({
    provider: { id: 'b', apiKey: 'fixture-b-2' }, constraint: { fallbackUsed: true, identity },
  })
})

it('does not transfer fallback consent when the selected connection changes its preferred key', async () => {
  const { runtime, backup, input } = await priorityGroupFailure()
  const confirmFallback = jest.fn(async () => {
    backup.credentialSelection = { strategy: 'balanced', preferredGroupId: 'b-1' }
    return true
  })

  const result = await runtime.resolveFallback({ ...input, confirmFallback })

  expect(confirmFallback).toHaveBeenCalledTimes(1)
  expect(confirmFallback).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'b', credentialSource: { kind: 'group', groupId: 'b-2' } }), input.signal)
  expect(result).toMatchObject({ reason: 'candidate_changed' })
  expect(result.selection).toBeUndefined()
})

it('limits fallback to group members and preserves stream, continuation and one-fallback fences', async () => {
  const f = fixture()
  const first = await f.runtime.resolvePreferred(f.request())
  if (first.kind !== 'ready') throw Error('blocked')
  f.providers[0].enabled = false
  const input = { ...f.request(), original: first.selection.constraint.identity, trigger: 'timeout' as const }
  const fallback = await f.runtime.resolveFallback(input)
  expect(fallback.selection?.provider.id).toBe('b')
  expect(fallback.selection?.constraint.fallbackUsed).toBe(true)
  for (const extra of [{ streamStarted: true }, { continuationBound: true }, { fallbackUsed: true }, { allowFallback: false }]) {
    expect((await f.runtime.resolveFallback({ ...input, ...extra })).selection).toBeUndefined()
  }
  f.providers[1].enabled = false; f.providers[2].enabled = false
  expect((await f.runtime.resolveFallback(input)).selection).toBeUndefined()
})

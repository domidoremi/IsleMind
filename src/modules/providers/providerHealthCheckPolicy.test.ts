import { recordProviderFailure, recordProviderSuccess } from './providerHealth'
import { createProviderHealthRepository, normalizeProviderHealthSnapshot } from './providerHealthRepository'
import { createProviderRuntimeHealth } from './providerRuntimeHealth'
import {
  classifyProviderHealthCheckError,
  isProviderHealthCheckFailoverEligible,
  isProviderHealthCheckRetryable,
  projectProviderHealthStatus,
} from './providerHealthCheckPolicy'

describe('provider health-check policy', () => {
  it('classifies transport and authentication failures with conservative retry semantics', () => {
    expect(classifyProviderHealthCheckError({ errorCode: 'ENOTFOUND' })).toMatchObject({
      kind: 'dns_error',
      retryable: true,
      failoverEligible: true,
    })
    expect(classifyProviderHealthCheckError({ status: 401, errorMessage: 'invalid api key' })).toMatchObject({
      kind: 'auth_error',
      retryable: false,
      failoverEligible: false,
    })
    expect(classifyProviderHealthCheckError({ status: 404, errorMessage: 'model not found' })).toMatchObject({
      kind: 'model_not_found',
      retryable: false,
      failoverEligible: false,
    })
    expect(classifyProviderHealthCheckError({ status: 503 })).toMatchObject({
      kind: 'provider_unavailable',
      retryable: true,
      failoverEligible: true,
    })
    expect(classifyProviderHealthCheckError({ status: 401 }).retryable).toBe(false)
    expect(classifyProviderHealthCheckError({ status: 404 }).retryable).toBe(false)
    expect(classifyProviderHealthCheckError({ status: 409 }).retryable).toBe(false)
    expect(classifyProviderHealthCheckError({ status: 425 }).retryable).toBe(false)
    expect(classifyProviderHealthCheckError({ status: 500 }).retryable).toBe(true)
    expect(isProviderHealthCheckRetryable({ status: 429 })).toBe(true)
    expect(isProviderHealthCheckFailoverEligible({ status: 400 })).toBe(false)
  })

  it('projects unavailable and recovering states without changing persisted health records', () => {
    expect(projectProviderHealthStatus({
      record: { status: 'circuit-open', consecutiveFailures: 3, circuitOpenUntilMs: 10_000 },
      nowMs: 1_000,
    })).toBe('unavailable')
    expect(projectProviderHealthStatus({
      record: {
        status: 'circuit-open',
        consecutiveFailures: 1,
        circuitOpenUntilMs: 10_000,
        lastFailureAtMs: 500,
        lastSuccessAtMs: 800,
      },
      nowMs: 1_000,
    })).toBe('recovering')
    expect(projectProviderHealthStatus({
      record: { status: 'healthy', consecutiveFailures: 0 },
      nowMs: 1_000,
    })).toBe('healthy')
  })

  it('keeps a newer rate limit when an older failure settles before an in-flight success', () => {
    const key = { providerId: 'provider', model: 'model', credentialGroupId: 'group' }
    const longLimit = recordProviderFailure(undefined, { key, trigger: 'rate_limited', nowMs: 3_000, retryAfterMs: 120_000 })
    const afterOlderLimit = recordProviderFailure(longLimit, { key, trigger: 'rate_limited', nowMs: 0, retryAfterMs: 1_000 })
    expect(afterOlderLimit.cooldownUntilMs).toBe(123_000)

    const afterSuccess = recordProviderSuccess(afterOlderLimit, { key, nowMs: 5_000, attemptStartedAtMs: 2_000 })

    expect(afterSuccess).toMatchObject({ status: 'cooldown', successes: 1, cooldownUntilMs: 123_000 })
  })

  it.each([
    { scenario: 'a different failure', lateSuccess: false },
    { scenario: 'a different failure and a late success', lateSuccess: true },
  ])('reads back the explicit rate limit after $scenario on the same credential', async ({ lateSuccess }) => {
    let persisted: string | undefined
    const storage = {
      getItem: async () => persisted,
      setItem: async (_key: string, value: string) => { persisted = value },
      removeItem: async () => { persisted = undefined },
    }
    const createRepository = () => createProviderHealthRepository(storage)
    const createHealth = () => createProviderRuntimeHealth(createRepository())
    const route = { providerId: 'provider', model: 'model', credentialGroupId: 'group' }
    const health = createHealth()
    await health.recordProviderRuntimeRouteFailure(route, { status: 429, nowMs: 3_000, retryAfterMs: 120_000 })
    await health.recordProviderRuntimeRouteFailure(route, { status: 500, nowMs: 4_000 })
    if (lateSuccess) await health.recordProviderRuntimeRouteSuccess(route, { nowMs: 5_000, attemptStartedAtMs: 2_000 })

    const reloaded = createHealth()
    expect(await reloaded.resolveProviderRuntimeHealthView(route, 24_000)).toMatchObject({
      status: 'cooldown', cooldownUntilMs: 123_000, lastFailureKind: 'server_error', successes: lateSuccess ? 1 : 0,
    })
    expect(await reloaded.resolveProviderRuntimeHealthView(route, 122_999)).toMatchObject({ status: 'cooldown' })
    expect(await reloaded.resolveProviderRuntimeHealthView(route, 123_000)).toMatchObject({ status: lateSuccess ? 'healthy' : 'degraded' })

    const clock = jest.spyOn(Date, 'now').mockReturnValue(6_000)
    try {
      await createRepository().retireCredentialFailures([{ providerId: route.providerId, groupId: route.credentialGroupId }])
    } finally {
      clock.mockRestore()
    }
    const afterRetirement = createHealth()
    expect(await afterRetirement.resolveProviderRuntimeHealthView(route, 23_999)).toMatchObject({
      status: lateSuccess ? 'healthy' : 'cooldown', cooldownUntilMs: lateSuccess ? undefined : 24_000,
      lastFailureKind: 'server_error',
    })
    expect(await afterRetirement.resolveProviderRuntimeHealthView(route, 24_000)).toMatchObject({
      status: lateSuccess ? 'healthy' : 'degraded',
    })
  })

  it('keeps a recent limit when the last success ages out of the health snapshot', async () => {
    let persisted: string | undefined
    const storage = {
      getItem: async () => persisted,
      setItem: async (_key: string, value: string) => { persisted = value },
      removeItem: async () => { persisted = undefined },
    }
    const open = () => createProviderRuntimeHealth(createProviderHealthRepository(storage))
    const route = { providerId: 'provider', model: 'model', credentialGroupId: 'group' }
    const staleRoute = { ...route, providerId: 'stale-provider' }
    const successAt = 1_000
    const retentionMs = 7 * 24 * 60 * 60 * 1_000
    const firstSuccessExpiredAt = successAt + retentionMs + 1
    const failureAt = firstSuccessExpiredAt - 60_000
    const deadline = failureAt + 120_000
    const health = open()
    await health.recordProviderRuntimeRouteSuccess(route, { nowMs: successAt })
    await health.recordProviderRuntimeRouteSuccess(staleRoute, { nowMs: successAt })
    await health.recordProviderRuntimeRouteFailure(route, { status: 429, nowMs: failureAt, retryAfterMs: 120_000 })

    const reopened = open()
    expect(await reopened.resolveProviderRuntimeHealthView(route, firstSuccessExpiredAt)).toMatchObject({
      status: 'cooldown', lastSuccessAtMs: successAt, lastFailureAtMs: failureAt, cooldownUntilMs: deadline,
    })
    expect(await reopened.resolveProviderRuntimeHealthView(staleRoute, firstSuccessExpiredAt)).toBeUndefined()
    expect(await reopened.resolveProviderRuntimeHealthView(route, deadline)).toMatchObject({ status: 'degraded' })
    expect(await reopened.resolveProviderRuntimeHealthView(route, failureAt + retentionMs + 1)).toBeUndefined()
  })

  it.each([429, 503] as const)('keeps the longest overlapping HTTP %i header deadline without a credential', async status => {
    let persisted: string | undefined
    const storage = {
      getItem: async () => persisted,
      setItem: async (_key: string, value: string) => { persisted = value },
      removeItem: async () => { persisted = undefined },
    }
    const open = () => createProviderHealthRepository(storage)
    const repository = open()
    const health = createProviderRuntimeHealth(repository)
    const req = { model: 'local-model', provider: { id: 'local', type: 'openai-compatible' as const,
      name: 'Local fixture', apiKey: '', apiKeySource: { kind: 'none' as const }, models: ['local-model'], enabled: true } }
    const route = health.providerRuntimeHealthRoute(req)
    const deadline = 121_000
    await Promise.all([
      health.recordProviderRuntimeRetryAfter({ req, status, receivedAtMs: 1_000, delayMs: 120_000 }),
      health.recordProviderRuntimeRetryAfter({ req, status, receivedAtMs: 2_000, delayMs: 30_000 }),
    ])

    const freshRepository = open()
    const fresh = createProviderRuntimeHealth(freshRepository)
    expect((await freshRepository.load({ nowMs: 32_000 })).records).toEqual([
      expect.objectContaining({ providerId: route.providerId, model: route.model, credentialGroupId: undefined, failures: 0,
        ...(status === 429 ? { credentialRetryAfterUntilMs: deadline } : { connectionRetryAfter: true, cooldownUntilMs: deadline }) }),
    ])
    expect(await fresh.resolveProviderRuntimeHealthView({ ...route, model: 'other-model' }, 32_000)).toBeUndefined()
    expect(await fresh.resolveProviderRuntimeHealthView(route, deadline - 1))
      .toMatchObject({ status: 'cooldown', cooldownUntilMs: deadline })
    expect(await fresh.resolveProviderRuntimeHealthView(route, deadline)).toBeUndefined()
    await repository.removeByProviderId(route.providerId, { nowMs: deadline - 1 })
    expect(await fresh.resolveProviderRuntimeHealthView(route, deadline - 1)).toBeUndefined()
  })

  it.each([429, 503])('keeps an active HTTP %i retry deadline at health snapshot capacity', async status => {
    let persisted: string | undefined
    const storage = {
      getItem: async () => persisted,
      setItem: async (_key: string, value: string) => { persisted = value },
      removeItem: async () => { persisted = undefined },
    }
    const open = () => createProviderHealthRepository(storage)
    const repository = open()
    const route = { providerId: 'provider', model: 'limited-model', credentialGroupId: 'group' }
    const failureAt = 1_000
    const retryAfterMs = 120_000
    const deadline = failureAt + retryAfterMs
    const health = createProviderRuntimeHealth(repository)
    await health.recordProviderRuntimeRouteFailure(route, { status, nowMs: failureAt, retryAfterMs })
    const ordinarySuccesses = Array.from({ length: 500 }, (_, index) => recordProviderSuccess(undefined, {
      key: { ...route, model: `other-${index}` }, nowMs: failureAt + index + 1,
    }))
    await repository.merge(ordinarySuccesses, { nowMs: failureAt + ordinarySuccesses.length })

    const reopened = open()
    const active = await reopened.load({ nowMs: deadline - 1 })
    expect(active.records).toHaveLength(500)
    expect(active.records.find(record => record.model === route.model)).toMatchObject(status === 429
      ? { credentialGroupId: route.credentialGroupId, credentialRetryAfterUntilMs: deadline }
      : { connectionRetryAfter: true, cooldownUntilMs: deadline })
    expect(active.records.some(record => record.model === 'other-0')).toBe(false)
    expect(await createProviderRuntimeHealth(reopened).resolveProviderRuntimeHealthView(route, deadline - 1))
      .toMatchObject({ status: 'cooldown', cooldownUntilMs: deadline })

    await createProviderRuntimeHealth(reopened).recordProviderRuntimeRouteSuccess({ ...route, model: 'after-expiry' }, { nowMs: deadline })
    const expired = await open().load({ nowMs: deadline })
    expect(expired.records).toHaveLength(500)
    expect(expired.records.some(record => record.model === route.model)).toBe(false)
    expect(expired.records.some(record => record.model === 'after-expiry')).toBe(true)
  })

  it('orders records by recent activity and preserves ties within each capacity priority', () => {
    const route = { providerId: 'provider', credentialGroupId: 'group' }
    const records = [
      recordProviderFailure(undefined, {
        key: { ...route, model: 'recent-first' }, trigger: 'server_error', nowMs: 400,
      }),
      recordProviderFailure(undefined, {
        key: { ...route, model: 'older-longer' }, trigger: 'rate_limited', nowMs: 100,
        retryAfterMs: 20_000, explicitCredentialRetryAfter: true,
      }),
      recordProviderFailure(undefined, {
        key: { ...route, model: 'active-first' }, trigger: 'rate_limited', nowMs: 200,
        retryAfterMs: 1_000, explicitCredentialRetryAfter: true,
      }),
      recordProviderFailure(undefined, {
        key: { providerId: route.providerId, model: 'active-tie', connectionRetryAfter: true },
        trigger: 'overloaded', nowMs: 200, retryAfterMs: 1_000,
      }),
      recordProviderSuccess(undefined, { key: { ...route, model: 'recent-tie' }, nowMs: 400 }),
    ]

    const modelOrder = (maxRecords: number) => normalizeProviderHealthSnapshot({ records }, { nowMs: 500, maxRecords })
      .records.map(record => record.model)
    expect(modelOrder(2)).toEqual(['active-first', 'active-tie'])
    expect(modelOrder(5)).toEqual(['active-first', 'active-tie', 'older-longer', 'recent-first', 'recent-tie'])
  })
})

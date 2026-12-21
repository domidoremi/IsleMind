import { bindExecutionTimerMirror } from '@/core/executionTimers'
import { ProviderHttpError } from './providerOperationResult'
import {
  createProviderUsageQueryConfiguration,
  createProviderUsageQueryRecipeExecutor,
  normalizeProviderUsageQueryConfiguration,
  parseProviderUsageQueryRecipesText,
  providerUsageQueryConfigurationFingerprint,
  PROVIDER_USAGE_QUERY_CONFIGURATION_SCHEMA,
  PROVIDER_USAGE_QUERY_EXAMPLE,
  PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE,
} from './providerUsageQueryRecipe'

const usageQueryInput = {
  providerBaseUrl: 'https://usage.example.test',
  recipe: { ...PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE, timeoutMs: 1_000 },
}

function captureUsageDeadline() {
  let expire: (() => void) | undefined
  let scheduledMs: number | undefined
  let scheduledCount = 0
  let cancelled = false
  const unbind = bindExecutionTimerMirror({
    schedule(callback, delayMs) {
      expire = callback
      scheduledMs = delayMs
      scheduledCount += 1
      return () => { cancelled = true }
    },
  })
  return {
    expire() {
      if (!expire) throw new Error('Usage deadline was not scheduled')
      expire()
    },
    get scheduledMs() { return scheduledMs },
    get scheduledCount() { return scheduledCount },
    get cancelled() { return cancelled },
    unbind,
  }
}

function usageResponse(
  status: number,
  text: () => Promise<string>,
  headers: Record<string, string> = {},
): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: null,
    text,
  } as unknown as Response
}

function pendingUsageResponse(status: number, mode: 'stream' | 'text') {
  let markStarted: () => void = () => undefined
  const started = new Promise<void>(resolve => { markStarted = resolve })
  let released = false
  let cancelled = false
  const read = () => {
    markStarted()
    return new Promise<never>(() => undefined)
  }
  const response = {
    ...usageResponse(status, read),
    ...(mode === 'stream' ? {
      body: {
        getReader: () => ({
          read,
          cancel: async () => { cancelled = true },
          releaseLock() { released = true },
        }),
      },
    } : {}),
  } as unknown as Response
  return { response, started, get released() { return released }, get cancelled() { return cancelled } }
}

describe('provider usage query configuration', () => {
  it('keeps custom usage queries disabled for legacy provider records', () => {
    expect(normalizeProviderUsageQueryConfiguration(undefined)).toEqual({
      schema: PROVIDER_USAGE_QUERY_CONFIGURATION_SCHEMA,
      enabled: false,
      recipes: [],
    })
  })

  it('parses and canonicalizes the safe data-only JSON recipe', () => {
    const recipes = parseProviderUsageQueryRecipesText(JSON.stringify(PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE))
    const configuration = createProviderUsageQueryConfiguration(true, recipes)

    expect(configuration.enabled).toBe(true)
    expect(configuration.recipes).toHaveLength(1)
    expect(configuration.recipes[0]).toEqual(PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE)
    expect(providerUsageQueryConfigurationFingerprint(configuration)).toMatch(/^1:1:/)
  })

  it('fails closed for absolute endpoints and malformed persisted recipes', () => {
    const absoluteRecipe = {
      ...PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE,
      path: 'https://billing.example.com/v1/usage',
    }
    expect(() => parseProviderUsageQueryRecipesText(JSON.stringify(absoluteRecipe))).toThrow()
    expect(normalizeProviderUsageQueryConfiguration({
      schema: PROVIDER_USAGE_QUERY_CONFIGURATION_SCHEMA,
      enabled: true,
      recipes: [absoluteRecipe],
    }).enabled).toBe(false)
  })

  it('never accepts the JavaScript compatibility example as executable configuration', () => {
    expect(PROVIDER_USAGE_QUERY_EXAMPLE).toContain('extractor": function(response)')
    expect(() => parseProviderUsageQueryRecipesText(PROVIDER_USAGE_QUERY_EXAMPLE)).toThrow()
  })
})

describe('provider usage query execution deadline', () => {
  it('bounds a request that never returns headers', async () => {
    const deadline = captureUsageDeadline()
    let requestSignal: AbortSignal | undefined
    const executor = createProviderUsageQueryRecipeExecutor({
      request: async (_input, init, timeoutMs) => {
        requestSignal = init?.signal ?? undefined
        expect(timeoutMs).toBe(1_000)
        return new Promise<Response>(() => undefined)
      },
    })
    try {
      const pending = executor.query(usageQueryInput)
      const rejected = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
      expect(deadline.scheduledMs).toBe(1_000)
      deadline.expire()
      await rejected
      expect(requestSignal?.aborted).toBe(true)
      expect(deadline.cancelled).toBe(true)
    } finally { deadline.unbind() }
  })

  it.each<[number, 'stream' | 'text']>([
    [200, 'stream'],
    [503, 'stream'],
    [200, 'text'],
    [503, 'text'],
  ])('bounds a pending HTTP %s %s body after headers', async (status, mode) => {
    const deadline = captureUsageDeadline()
    const body = pendingUsageResponse(status, mode)
    const executor = createProviderUsageQueryRecipeExecutor({ request: async () => body.response })
    try {
      const pending = executor.query(usageQueryInput)
      const rejected = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
      await body.started
      expect(deadline.scheduledCount).toBe(1)
      deadline.expire()
      await rejected
      if (mode === 'stream') {
        expect(body.released).toBe(true)
        expect(body.cancelled).toBe(true)
      }
    } finally { deadline.unbind() }
  })

  it.each(['stream', 'text'] as const)('preserves caller cancellation during a pending %s body', async mode => {
    const deadline = captureUsageDeadline()
    const caller = new AbortController()
    const reason = Object.assign(new Error('Usage refresh was cancelled'), { name: 'AbortError' })
    const body = pendingUsageResponse(200, mode)
    const executor = createProviderUsageQueryRecipeExecutor({ request: async () => body.response })
    try {
      const pending = executor.query({ ...usageQueryInput, signal: caller.signal })
      const rejected = expect(pending).rejects.toBe(reason)
      await body.started
      caller.abort(reason)
      await rejected
      if (mode === 'stream') {
        expect(body.released).toBe(true)
        expect(body.cancelled).toBe(true)
      }
      expect(deadline.cancelled).toBe(true)
    } finally { deadline.unbind() }
  })

  it('keeps the timeout classification when the native controller drops its abort reason', async () => {
    const deadline = captureUsageDeadline()
    const OriginalAbortController = globalThis.AbortController
    class ReasonlessAbortController extends OriginalAbortController {
      constructor() {
        super()
        Object.defineProperty(this.signal, 'reason', { get: () => undefined })
      }

      override abort() { super.abort() }
    }
    globalThis.AbortController = ReasonlessAbortController
    const executor = createProviderUsageQueryRecipeExecutor({
      request: async () => new Promise<Response>(() => undefined),
    })
    try {
      const pending = executor.query(usageQueryInput)
      const rejected = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
      deadline.expire()
      await rejected
    } finally {
      globalThis.AbortController = OriginalAbortController
      deadline.unbind()
    }
  })

  it('keeps a successful extraction and clears the operation deadline', async () => {
    const deadline = captureUsageDeadline()
    let requestSignal: AbortSignal | undefined
    const executor = createProviderUsageQueryRecipeExecutor({
      request: async (_input, init) => {
        requestSignal = init?.signal ?? undefined
        return usageResponse(200, async () => '{"remaining":42,"unit":"USD","is_active":true}')
      },
    })
    try {
      await expect(executor.query(usageQueryInput)).resolves.toMatchObject({
        status: 200, remaining: 42, exhausted: false, unit: 'USD', isValid: true,
      })
      expect(deadline.cancelled).toBe(true)
      deadline.expire()
      expect(requestSignal?.aborted).toBe(false)
    } finally { deadline.unbind() }
  })

  it('keeps the HTTP error body and retry-after value', async () => {
    const executor = createProviderUsageQueryRecipeExecutor({
      request: async () => usageResponse(429, async () => 'quota exhausted', { 'retry-after': '2' }),
    })
    const pending = executor.query(usageQueryInput)
    await expect(pending).rejects.toBeInstanceOf(ProviderHttpError)
    await expect(pending).rejects.toMatchObject({ status: 429, responseText: 'quota exhausted', retryAfterMs: 2_000 })
  })

  it('keeps the response byte limit', async () => {
    const executor = createProviderUsageQueryRecipeExecutor({
      request: async () => usageResponse(200, async () => '12345'),
    })
    await expect(executor.query({
      ...usageQueryInput,
      recipe: { ...usageQueryInput.recipe, maxResponseBytes: 4 },
    })).rejects.toMatchObject({ code: 'response_too_large' })
  })

  it('cancels a response that exceeds its declared byte limit before reading the body', async () => {
    const cancel = jest.fn(() => new Promise<void>(() => undefined))
    const text = jest.fn(async () => '12345')
    const response = {
      ...usageResponse(200, text, { 'content-length': '5' }),
      body: { cancel },
    } as unknown as Response
    const executor = createProviderUsageQueryRecipeExecutor({ request: async () => response })

    await expect(executor.query({
      ...usageQueryInput, recipe: { ...usageQueryInput.recipe, maxResponseBytes: 4 },
    })).rejects.toMatchObject({ code: 'response_too_large' })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(text).not.toHaveBeenCalled()
  })

  it('bounds a pending stream cancellation after the response byte limit is exceeded', async () => {
    const deadline = captureUsageDeadline()
    let markCancelling: () => void = () => undefined
    const cancelling = new Promise<void>(resolve => { markCancelling = resolve })
    let released = false
    const response = {
      ...usageResponse(200, async () => ''),
      body: { getReader: () => ({
        read: async () => ({ done: false, value: new Uint8Array(5) }),
        cancel() { markCancelling(); return new Promise<void>(() => undefined) },
        releaseLock() { released = true },
      }) },
    } as unknown as Response
    const executor = createProviderUsageQueryRecipeExecutor({ request: async () => response })
    try {
      const pending = executor.query({
        ...usageQueryInput, recipe: { ...usageQueryInput.recipe, maxResponseBytes: 4 },
      })
      const rejected = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
      await cancelling
      deadline.expire()
      await rejected
      expect(released).toBe(true)
      expect(deadline.cancelled).toBe(true)
    } finally { deadline.unbind() }
  })
})

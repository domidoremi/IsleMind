import { createMcpCatalogPolicy, type McpCatalogServer } from './mcpCatalogPolicy'
import { createMcpClientAdapter } from './mcpClientAdapter'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

function server(id = 'remote'): McpCatalogServer {
  return {
    id, name: id, url: `https://example.invalid/${id}`, transport: 'streamable-http',
    enabled: true, status: 'disconnected', manifestTtlMs: 60000,
    tools: [], resources: [], prompts: [], approvedToolNames: [], createdAt: 10, updatedAt: 10,
  }
}

function fixture() {
  const original = server()
  let saved = [original]
  let holdFirstPage = true
  let heldSignal: AbortSignal | undefined
  const firstPageStarted = deferred<void>()
  const releaseFirstPage = deferred<void>()
  const calls: { method: string; cursor?: string }[] = []
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    calls.push({ method: request.method, cursor: request.params.cursor })
    const respond = (result: Record<string, unknown>) => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
    }) as unknown as Response
    if (request.method === 'server/discover') {
      return respond({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } })
    }
    if (request.method !== 'tools/list') throw new Error(`Unexpected MCP request: ${request.method}`)
    if (holdFirstPage) {
      holdFirstPage = false
      heldSignal = init?.signal ?? undefined
      firstPageStarted.resolve()
      // Deliberately complete late to exercise transports that have already
      // received a response when local cancellation reaches them.
      await releaseFirstPage.promise
      return respond({ tools: [], nextCursor: 'stale-page' })
    }
    return respond({ tools: [] })
  })
  const client = createMcpClientAdapter()
  const write = jest.fn(async (next: readonly McpCatalogServer[]) => { saved = [...next] })
  const log = jest.fn(async () => undefined)
  const catalog = createMcpCatalogPolicy({
    builtinServerId: 'builtin',
    loadServers: async () => saved,
    saveServers: write,
    builtinServer: () => ({ ...server('builtin'), url: 'islemind://builtin' }),
    discover: client.discover,
    invalidateSession: client.invalidate,
    reconcileSessions: client.reconcile,
    normalizeServerUrl: value => value.url,
    isAllowedServerUrl: value => value.id === 'builtin' || value.url.startsWith('https://'),
    explicitHttpOnlyErrorText: () => 'HTTP transport required',
    logOperation: log,
    now: () => 100,
  })
  return {
    original, catalog, calls, write, log, firstPageStarted, releaseFirstPage,
    signal: () => heldSignal,
    saved: () => saved,
    clearRecord: async () => { saved = [] },
    dispose: () => { client.reconcile([]); fetch.mockRestore() },
  }
}

it('clears an active catalog discovery without reviving it or cancelling a replacement with the same ID', async () => {
  const f = fixture()
  const refreshing = f.catalog.refreshManifest(f.original)
  const staleResult = refreshing.then(
    value => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  )
  try {
    await f.firstPageStarted.promise
    await f.catalog.clearServers(f.clearRecord)
    expect(f.signal()?.aborted).toBe(true)
    expect(f.saved()).toEqual([])

    const replacement = { ...f.original, name: 'Replacement', updatedAt: 200 }
    const registered = await f.catalog.upsertServer(replacement, { expectedServer: null })
    const refreshed = await f.catalog.refreshManifest(registered)
    expect(refreshed).toMatchObject({ name: 'Replacement', status: 'connected' })

    const nextTurn = new Promise<void>(resolve => setImmediate(resolve))
    expect(await Promise.race([staleResult, nextTurn])).toMatchObject({ error: f.signal()?.reason })
    f.releaseFirstPage.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect((await staleResult).error).toMatchObject({ name: 'AbortError' })
    expect(f.calls.some(call => call.cursor === 'stale-page')).toBe(false)
    expect(f.saved()).toEqual([refreshed])
    expect(f.write).toHaveBeenCalledTimes(2)
    expect(f.log).toHaveBeenCalledTimes(1)

    await expect(f.catalog.refreshManifest(refreshed)).resolves.toMatchObject({ name: 'Replacement', status: 'connected' })
    expect(f.calls.filter(call => call.method === 'server/discover')).toHaveLength(2)
  } finally {
    f.releaseFirstPage.resolve()
    await staleResult
    f.dispose()
  }
})

it('keeps an active discovery usable when durable catalog deletion fails', async () => {
  const f = fixture()
  const refreshing = f.catalog.refreshManifest(f.original)
  const deletionFailure = new Error('Synthetic catalog deletion failure')
  try {
    await f.firstPageStarted.promise
    await expect(f.catalog.clearServers(async () => { throw deletionFailure })).rejects.toBe(deletionFailure)
    expect(f.signal()?.aborted).toBe(false)
    expect(f.saved()).toEqual([f.original])

    f.releaseFirstPage.resolve()
    const refreshed = await refreshing
    expect(refreshed.status).toBe('connected')
    expect(f.saved()).toEqual([refreshed])
    expect(f.calls.some(call => call.cursor === 'stale-page')).toBe(true)
    expect(f.calls.filter(call => call.method === 'server/discover')).toHaveLength(1)
    expect(f.write).toHaveBeenCalledTimes(1)
  } finally {
    f.releaseFirstPage.resolve()
    await Promise.allSettled([refreshing])
    f.dispose()
  }
})

function failedDiscoveryFixture(holdErrorWrite = false) {
  const original = server()
  let saved = [original]
  let failFirstList = true
  let holdReplacementPage = false
  let replacementSignal: AbortSignal | undefined
  const errorWriteStarted = deferred<void>()
  const releaseErrorWrite = deferred<void>()
  const replacementPageStarted = deferred<void>()
  const releaseReplacementPage = deferred<void>()
  if (!holdErrorWrite) releaseErrorWrite.resolve()
  const calls: { method: string }[] = []
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    calls.push({ method: request.method })
    const respond = (result: Record<string, unknown>) => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
    }) as unknown as Response
    if (request.method === 'server/discover') {
      return respond({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } })
    }
    if (request.method !== 'tools/list') throw new Error(`Unexpected MCP request: ${request.method}`)
    if (failFirstList) {
      failFirstList = false
      return respond({ tools: null })
    }
    if (holdReplacementPage) {
      holdReplacementPage = false
      replacementSignal = init?.signal ?? undefined
      replacementPageStarted.resolve()
      await releaseReplacementPage.promise
    }
    return respond({ tools: [] })
  })
  const client = createMcpClientAdapter()
  const log = jest.fn(async () => undefined)
  const catalog = createMcpCatalogPolicy({
    builtinServerId: 'builtin',
    loadServers: async () => saved,
    saveServers: async next => {
      saved = [...next]
      if (next.some(item => item.status === 'error')) {
        errorWriteStarted.resolve()
        await releaseErrorWrite.promise
      }
    },
    builtinServer: () => ({ ...server('builtin'), url: 'islemind://builtin' }),
    discover: client.discover,
    invalidateSession: client.invalidate,
    reconcileSessions: client.reconcile,
    normalizeServerUrl: value => value.url,
    isAllowedServerUrl: value => value.id === 'builtin' || value.url.startsWith('https://'),
    explicitHttpOnlyErrorText: () => 'HTTP transport required',
    logOperation: log,
    now: () => 100,
  })
  return {
    original, client, catalog, calls, log, errorWriteStarted, releaseErrorWrite,
    replacementPageStarted, releaseReplacementPage,
    holdReplacement: () => { holdReplacementPage = true },
    signal: () => replacementSignal,
    saved: () => saved,
    dispose: () => { client.reconcile([]); fetch.mockRestore() },
  }
}

it('reports invalidation instead of a stale list failure while sibling requests are draining', async () => {
  const draining = deferred<void>()
  const held = deferred<Response>()
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    if (request.method === 'tools/list') throw new Error('tools unavailable')
    init?.signal?.addEventListener('abort', () => draining.resolve(), { once: true })
    return held.promise
  })
  const client = createMcpClientAdapter()
  const target = { ...server(), transport: 'sse' as const }
  const outcome = client.discover(target).catch((error: unknown) => error)
  try {
    await draining.promise
    client.invalidate(target)
    const nextTurn = new Promise<void>(resolve => setImmediate(resolve))
    expect(await Promise.race([outcome, nextTurn])).toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledTimes(3)
  } finally {
    held.resolve(new Response())
    await outcome
    fetch.mockRestore()
  }
})

it('returns a failed discovery without waiting for sibling fetches that ignore abort', async () => {
  const requests: string[] = []
  const held: { resolve: (response: Response) => void; signal?: AbortSignal; cancel: jest.Mock; text: jest.Mock }[] = []
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    requests.push(request.method)
    const respond = (result: Record<string, unknown>) => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
    }) as unknown as Response
    if (request.method === 'server/discover') {
      return respond({ supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {}, prompts: {} } })
    }
    if (request.method === 'tools/list') return respond({ tools: null })

    const response = deferred<Response>()
    const cancel = jest.fn().mockResolvedValue(undefined)
    const text = jest.fn()
    held.push({ resolve: response.resolve, signal: init?.signal ?? undefined, cancel, text })
    return response.promise
  })
  const client = createMcpClientAdapter()
  const target = { ...server(), transport: 'sse' as const }
  const caller = new AbortController()
  let discoveryError: unknown
  let settled = false
  const discovery = client.discover(target, { signal: caller.signal }).then(
    () => { settled = true },
    (error: unknown) => { discoveryError = error; settled = true },
  )
  try {
    const settledBeforeDeadline = await Promise.race([
      discovery.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000)),
    ])
    expect(settledBeforeDeadline).toBe(true)
    expect(settled).toBe(true)
    expect(discoveryError).toMatchObject({ message: 'MCP tools/list returned an invalid list.' })
    expect([...requests].sort()).toEqual(['prompts/list', 'resources/list', 'tools/list'])
    expect(held).toHaveLength(2)
    for (const sibling of held) {
      expect(sibling.signal?.aborted).toBe(true)
      expect(sibling.signal?.reason).toBe(discoveryError)
    }
    expect(caller.signal.aborted).toBe(false)
  } finally {
    for (const sibling of held) {
      const lateResponse = Object.assign(new Response(), { text: sibling.text })
      Object.defineProperty(lateResponse, 'body', { value: { cancel: sibling.cancel } })
      sibling.resolve(lateResponse)
    }
    await discovery
    await new Promise<void>(resolve => setImmediate(resolve))
    fetch.mockRestore()
  }
  for (const sibling of held) {
    expect(sibling.cancel).toHaveBeenCalledTimes(1)
    expect(sibling.text).not.toHaveBeenCalled()
  }
  expect(requests).toHaveLength(3)
})

it('records an ordinary discovery failure and renegotiates before the next catalog refresh', async () => {
  const f = failedDiscoveryFixture()
  try {
    const failed = await f.catalog.refreshManifest(f.original)
    expect(failed).toMatchObject({ status: 'error', lastError: 'MCP tools/list returned an invalid list.' })
    expect(f.saved()).toEqual([failed])
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({
      status: 'error', detail: 'refresh_failed',
      error: expect.objectContaining({ message: failed.lastError }),
    }))

    await expect(f.catalog.refreshManifest(failed)).resolves.toMatchObject({ status: 'connected' })
    expect(f.calls.filter(call => call.method === 'server/discover')).toHaveLength(2)
  } finally {
    f.dispose()
  }
})

it('does not let a delayed discovery failure invalidate a same-configuration replacement owner', async () => {
  const f = failedDiscoveryFixture(true)
  const refreshing = f.catalog.refreshManifest(f.original)
  let replacement: Promise<{ value?: unknown; error?: unknown }> | undefined
  try {
    await f.errorWriteStarted.promise
    expect(f.saved()[0]).toMatchObject({ status: 'error' })

    // Rebuild the client while the old catch is awaiting its durable error write.
    // The ID, URL and transport stay equal, so a configuration snapshot cannot
    // distinguish the retired owner from this replacement (the ABA case).
    f.client.invalidate(f.original)
    f.holdReplacement()
    replacement = f.client.discover({ ...f.original }).then(
      value => ({ value }),
      (error: unknown) => ({ error }),
    )
    await f.replacementPageStarted.promise
    expect(f.signal()?.aborted).toBe(false)
    expect(f.calls.filter(call => call.method === 'server/discover')).toHaveLength(2)

    f.releaseErrorWrite.resolve()
    const failed = await refreshing
    expect(failed).toMatchObject({ status: 'error', lastError: 'MCP tools/list returned an invalid list.' })
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({
      status: 'error', detail: 'refresh_failed',
      error: expect.objectContaining({ message: failed.lastError }),
    }))
    expect(f.signal()?.aborted).toBe(false)

    f.releaseReplacementPage.resolve()
    expect(await replacement).toMatchObject({ value: { tools: [] } })
    await f.client.discover(f.original)
    expect(f.calls.filter(call => call.method === 'server/discover')).toHaveLength(2)
  } finally {
    f.releaseErrorWrite.resolve()
    f.releaseReplacementPage.resolve()
    await Promise.allSettled([refreshing, replacement])
    f.dispose()
  }
})

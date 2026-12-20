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

    f.releaseFirstPage.resolve()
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

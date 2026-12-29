import { createMcpCatalogPolicy, type McpCatalogDiscovery, type McpCatalogServer } from './mcpCatalogPolicy'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

function server(id = 'remote'): McpCatalogServer {
  return {
    id, name: id, url: `https://example.invalid/${id}`, transport: 'streamable-http',
    enabled: true, status: 'disconnected', manifestTtlMs: 60000,
    tools: [], resources: [], prompts: [], approvedToolNames: [], createdAt: 10, updatedAt: 10,
  }
}

function fixture(initial = [server()]) {
  let saved = initial
  const write = jest.fn(async (next: readonly McpCatalogServer[]) => { saved = [...next] })
  const clearRecord = jest.fn(async () => { saved = [] })
  const discover = jest.fn(async (_value: McpCatalogServer): Promise<McpCatalogDiscovery> => ({
    tools: [], resources: [], prompts: [],
  }))
  const invalidate = jest.fn()
  const reconcile = jest.fn()
  const logOperation = jest.fn(async () => {})
  const catalog = createMcpCatalogPolicy({
    builtinServerId: 'builtin',
    loadServers: async () => saved,
    saveServers: (next) => write(next),
    builtinServer: () => ({ ...server('builtin'), url: 'islemind://builtin' }),
    discover,
    invalidateSession: invalidate,
    reconcileSessions: reconcile,
    normalizeServerUrl: value => value.url,
    isAllowedServerUrl: value => value.id === 'builtin' || value.url.startsWith('https://'),
    explicitHttpOnlyErrorText: () => 'HTTP transport required',
    logOperation,
    now: () => 100,
  })
  return { catalog, write, clearRecord, discover, invalidate, reconcile, logOperation, saved: () => saved }
}

it('does not delete stored configuration when an explicit refresh rejects its endpoint', async () => {
  const legacy = { ...server(), url: 'wss://example.invalid/legacy', transport: 'websocket' as const }
  const f = fixture([legacy, server('unrelated')])
  const result = await f.catalog.refreshManifest(legacy)
  expect(result).toMatchObject({ id: legacy.id, status: 'error', lastError: 'HTTP transport required' })
  expect(f.saved()).toEqual([legacy, server('unrelated')])
  expect(f.write).not.toHaveBeenCalled()
  expect(f.discover).not.toHaveBeenCalled()
})

it('serializes read-modify-write mutations so concurrent additions preserve unrelated servers', async () => {
  const f = fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const persist = f.write.getMockImplementation()!
  f.write.mockImplementationOnce(async next => {
    entered.resolve()
    await release.promise
    await persist(next)
  })
  const first = f.catalog.upsertServer(server('first'))
  await entered.promise
  const second = f.catalog.upsertServer(server('second'))
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  release.resolve()
  await Promise.all([first, second])
  expect(f.saved().map(item => item.id).sort()).toEqual(['first', 'remote', 'second'])
})

it('allocates a fresh preset ID after queued edits without replacing customized connections or copying approvals', async () => {
  const preset = server('mcp-preset-example')
  const custom = { ...server('custom'), id: preset.id, approvedToolNames: ['custom-tool'] }
  const another = { ...server('another'), id: preset.id + '-2' }
  const f = fixture([custom])
  const saving = f.catalog.upsertServer(another, { expectedServer: null })
  const installing = f.catalog.upsertServer(preset, { expectedServer: null, installPreset: true })
  const [, installed] = await Promise.all([saving, installing])
  expect(installed).toEqual({ ...preset, id: preset.id + '-3' })
  expect(f.saved()).toEqual([installed, another, custom])
  expect(f.discover).not.toHaveBeenCalled()
})

it('rejects a preset whose endpoint was just saved under another ID but keeps manual shared endpoints available', async () => {
  const f = fixture()
  const custom = { ...server('custom'), approvedToolNames: ['custom-tool'] }
  const preset = { ...server('mcp-preset-example'), url: custom.url }
  const saving = f.catalog.upsertServer(custom, { expectedServer: null })
  const installing = f.catalog.upsertServer(preset, { expectedServer: null, installPreset: true })
  await Promise.all([saving, expect(installing).rejects.toThrow('mcp_catalog_conflict')])
  expect(f.write).toHaveBeenCalledTimes(1)
  expect(f.saved()).toEqual([custom, server()])
  const manual = { ...server('another'), url: custom.url }
  await f.catalog.upsertServer(manual, { expectedServer: null })
  expect(f.saved()).toEqual([manual, custom, server()])
  expect(f.discover).not.toHaveBeenCalled()
})

it('clears after an in-flight write and reconciles sessions only after durable deletion', async () => {
  const f = fixture()
  const writeEntered = deferred<void>()
  const releaseWrite = deferred<void>()
  const clearEntered = deferred<void>()
  const releaseClear = deferred<void>()
  const persist = f.write.getMockImplementation()!
  const remove = f.clearRecord.getMockImplementation()!
  f.write.mockImplementationOnce(async next => {
    writeEntered.resolve()
    await releaseWrite.promise
    await persist(next)
  })
  f.clearRecord.mockImplementationOnce(async () => {
    clearEntered.resolve()
    await releaseClear.promise
    await remove()
  })
  const writing = f.catalog.upsertServer(server('first'))
  await writeEntered.promise
  const clearing = f.catalog.clearServers(f.clearRecord)
  try {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
    expect(f.clearRecord).not.toHaveBeenCalled()
    expect(f.reconcile).not.toHaveBeenCalled()
    releaseWrite.resolve()
    await writing
    await clearEntered.promise
    expect(f.saved().map(item => item.id).sort()).toEqual(['first', 'remote'])
    expect(f.reconcile).toHaveBeenCalledTimes(1)
    expect(f.reconcile.mock.calls[0][0]).toEqual(f.saved())
    releaseClear.resolve()
    await clearing
    expect(f.saved()).toEqual([])
    expect(f.clearRecord).toHaveBeenCalledTimes(1)
    expect(f.reconcile).toHaveBeenLastCalledWith([])
    expect(f.reconcile).toHaveBeenCalledTimes(2)
  } finally {
    releaseWrite.resolve()
    releaseClear.resolve()
    await Promise.all([writing, clearing])
  }
})

it('preserves configuration and sessions after a failed deletion, then resumes mutations and retries clearing', async () => {
  const f = fixture()
  const failure = new Error('catalog deletion failed')
  f.clearRecord.mockRejectedValueOnce(failure)
  await expect(f.catalog.clearServers(f.clearRecord)).rejects.toBe(failure)
  expect(f.saved()).toEqual([server()])
  expect(f.reconcile).not.toHaveBeenCalled()

  await f.catalog.upsertServer(server('later'))
  expect(f.saved().map(item => item.id)).toEqual(['later', 'remote'])
  f.reconcile.mockClear()
  await f.catalog.clearServers(f.clearRecord)
  expect(f.saved()).toEqual([])
  expect(f.clearRecord).toHaveBeenCalledTimes(2)
  expect(f.reconcile.mock.calls).toEqual([[[]]])
})

it('does not restore a cleared catalog when an earlier manifest discovery completes', async () => {
  const f = fixture()
  const original = (await f.catalog.listServers()).find(item => item.id === 'remote')!
  const discovery = deferred<McpCatalogDiscovery>()
  const entered = deferred<void>()
  f.discover.mockImplementationOnce(() => { entered.resolve(); return discovery.promise })
  const refreshing = f.catalog.refreshManifest(original)
  const outcome = refreshing.catch(error => error)
  await entered.promise
  await f.catalog.clearServers(f.clearRecord)
  discovery.resolve({ tools: [{ name: 'read' }], resources: [], prompts: [] })
  expect(await outcome).toEqual(expect.objectContaining({ message: 'mcp_catalog_conflict' }))
  expect(f.saved()).toEqual([])
  expect(f.write).not.toHaveBeenCalled()
  expect(f.invalidate).not.toHaveBeenCalled()
  expect(f.reconcile.mock.calls).toEqual([[[]]])
})

it.each(['clear', 'remove', 'replace'] as const)(
  'rejects a stale manifest queued behind %s and an identical reinstall, but permits a fresh refresh',
  async deletion => {
    const f = fixture()
    const entered = deferred<void>(), release = deferred<void>()
    f.discover.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      if (deletion === 'remove') throw new Error('old server failed')
      return { tools: [{ name: 'stale' }], resources: [], prompts: [] }
    })
    const refreshing = f.catalog.refreshManifest(server())
    await entered.promise
    const deleting = deletion === 'clear' ? f.catalog.clearServers(f.clearRecord)
      : deletion === 'remove' ? f.catalog.removeServer('remote') : f.catalog.saveServers([])
    const installing = f.catalog.upsertServer(server(), { expectedServer: null })
    release.resolve()
    await expect(refreshing).rejects.toMatchObject({ name: 'McpCatalogConflictError', serverId: 'remote' })
    await deleting
    const replacement = await installing
    expect(f.saved()).toEqual([replacement])
    expect(f.write).toHaveBeenCalledTimes(deletion === 'clear' ? 1 : 2)
    expect(f.logOperation).not.toHaveBeenCalled()
    await expect(f.catalog.refreshManifest(replacement)).resolves.toMatchObject({ status: 'connected', tools: [] })
  },
)

it('does not return a stale connected status after the committed manifest was cleared during logging', async () => {
  const f = fixture()
  const logging = deferred<void>(), release = deferred<void>()
  f.logOperation.mockImplementationOnce(() => { logging.resolve(); return release.promise })
  const refreshing = f.catalog.refreshManifest(server())
  await logging.promise
  expect(f.saved()[0].status).toBe('connected')
  await f.catalog.clearServers(f.clearRecord)
  release.resolve()
  await expect(refreshing).rejects.toMatchObject({ name: 'McpCatalogConflictError', serverId: 'remote' })
  expect(f.saved()).toEqual([])
})

it('keeps a refresh usable across removal of a different server', async () => {
  const f = fixture([server(), server('other')])
  const entered = deferred<void>(), discovery = deferred<McpCatalogDiscovery>()
  f.discover.mockImplementationOnce(() => { entered.resolve(); return discovery.promise })
  const refreshing = f.catalog.refreshManifest(server())
  await entered.promise
  await f.catalog.removeServer('other')
  discovery.resolve({ tools: [], resources: [], prompts: [] })
  const refreshed = await refreshing
  expect(refreshed.status).toBe('connected')
  expect(f.saved()).toEqual([refreshed])
})

it.each(['endpoint', 'approval', 'deleted'] as const)(
  'cannot apply a delayed manifest over a concurrent %s change',
  async change => {
    const f = fixture()
    const original = (await f.catalog.listServers()).find(item => item.id === 'remote')!
    const discovery = deferred<McpCatalogDiscovery>()
    const entered = deferred<void>()
    f.discover.mockImplementationOnce(() => { entered.resolve(); return discovery.promise })
    const refreshing = f.catalog.refreshManifest(original)
    const outcome = refreshing.then(value => value, error => error)
    await entered.promise
    if (change === 'deleted') await f.catalog.removeServer(original.id)
    else await f.catalog.upsertServer({
      ...original, updatedAt: 11,
      ...(change === 'endpoint' ? { url: 'https://example.invalid/changed' } : { approvedToolNames: ['selected-only'] }),
    })
    const concurrent = f.saved()
    discovery.resolve({ tools: [{ name: 'read', inputSchema: { type: 'object' } }], resources: [], prompts: [] })
    expect(await outcome).toEqual(expect.objectContaining({ message: 'mcp_catalog_conflict' }))
    expect(f.saved()).toEqual(concurrent)
    expect(f.invalidate).not.toHaveBeenCalled()
  },
)

it('does not resurrect a removed server by starting a refresh from a stale details screen', async () => {
  const f = fixture([])
  await expect(f.catalog.refreshManifest(server())).rejects.toThrow('mcp_catalog_conflict')
  expect(f.discover).not.toHaveBeenCalled()
  expect(f.write).not.toHaveBeenCalled()
})

it('binds edits, approvals and deletion to the displayed configuration, while preserving unrelated records', async () => {
  const f = fixture([server(), server('unrelated')])
  const original = (await f.catalog.listServers()).find(item => item.id === 'remote')!
  await f.catalog.upsertServer({ ...original, name: 'concurrent name' }, { expectedServer: original })
  const writes = f.write.mock.calls.length
  await expect(f.catalog.upsertServer({ ...original, enabled: false }, { expectedServer: original }))
    .rejects.toThrow('mcp_catalog_conflict')
  await expect(f.catalog.removeServer(original.id, { expectedServer: original }))
    .rejects.toThrow('mcp_catalog_conflict')
  await expect(f.catalog.upsertServer(server(), { expectedServer: null }))
    .rejects.toThrow('mcp_catalog_conflict')
  expect(f.write).toHaveBeenCalledTimes(writes)
  expect(f.saved().find(item => item.id === 'remote')?.name).toBe('concurrent name')
  expect(f.saved().find(item => item.id === 'unrelated')).toMatchObject(server('unrelated'))
})

it('does not turn a catalog persistence failure into a connection failure or overwrite the cached manifest', async () => {
  const f = fixture()
  f.write.mockRejectedValueOnce(new Error('storage unavailable'))
  await expect(f.catalog.refreshManifest(server())).rejects.toThrow('storage unavailable')
  expect(f.saved()).toEqual([server()])
  expect(f.write).toHaveBeenCalledTimes(1)
  expect(f.invalidate).not.toHaveBeenCalled()
  await f.catalog.upsertServer(server('later'))
  expect(f.saved().map(item => item.id)).toEqual(['later', 'remote'])
})

it('drops an aborted queued mutation without poisoning later local saves', async () => {
  const f = fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const persist = f.write.getMockImplementation()!
  f.write.mockImplementationOnce(async next => { entered.resolve(); await release.promise; await persist(next) })
  const first = f.catalog.upsertServer(server('first'))
  await entered.promise
  const abort = new AbortController()
  const reason = new Error('cancel queued mutation')
  const queued = f.catalog.upsertServer(server('cancelled'), { signal: abort.signal })
  const outcome = queued.catch(error => error)
  abort.abort(reason)
  release.resolve()
  await first
  expect(await outcome).toBe(reason)
  await f.catalog.upsertServer(server('later'))
  expect(f.saved().map(item => item.id).sort()).toEqual(['first', 'later', 'remote'])
})

it('detaches queued save values, including nested schemas, from later caller mutation', async () => {
  const f = fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const persist = f.write.getMockImplementation()!
  f.write.mockImplementationOnce(async next => { entered.resolve(); await release.promise; await persist(next) })
  const first = f.catalog.upsertServer(server('first'))
  await entered.promise
  const input = { ...server('queued'), tools: [{ name: 'read', serverId: 'queued', permission: 'read-only' as const, enabled: false, inputSchema: { properties: { scope: { const: 'shown' } } } }] }
  const queued = f.catalog.upsertServer(input, { expectedServer: null })
  input.name = 'mutated after enqueue'
  input.tools[0].enabled = true
  input.tools[0].inputSchema.properties.scope.const = 'changed'
  release.resolve()
  await Promise.all([first, queued])
  expect(f.saved().find(item => item.id === 'queued')).toMatchObject({
    name: 'queued', tools: [{ enabled: false, inputSchema: { properties: { scope: { const: 'shown' } } } }],
  })
})

it('does not let caller mutation of a queued removal expectation authorize a different saved configuration', async () => {
  const f = fixture()
  const original = (await f.catalog.listServers()).find(item => item.id === 'remote')!
  const entered = deferred<void>()
  const release = deferred<void>()
  const persist = f.write.getMockImplementation()!
  f.write.mockImplementationOnce(async next => { entered.resolve(); await release.promise; await persist(next) })
  const first = f.catalog.upsertServer({ ...original, name: 'concurrent saved configuration' })
  await entered.promise
  const options = { expectedServer: original }
  const removal = f.catalog.removeServer('remote', options)
  const outcome = removal.catch(error => error)
  options.expectedServer.name = 'concurrent saved configuration'
  release.resolve()
  await first
  expect(await outcome).toEqual(expect.objectContaining({ message: 'mcp_catalog_conflict' }))
  expect(f.saved().find(item => item.id === 'remote')?.name).toBe('concurrent saved configuration')
  expect(f.write).toHaveBeenCalledTimes(1)
})

it('detaches a queued whole-catalog save before a caller replaces its array', async () => {
  const f = fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const persist = f.write.getMockImplementation()!
  f.write.mockImplementationOnce(async next => { entered.resolve(); await release.promise; await persist(next) })
  const first = f.catalog.upsertServer(server('first'))
  await entered.promise
  const input = [server('shown')]
  const saving = f.catalog.saveServers(input)
  input.push(server('unreviewed'))
  input[0].name = 'changed after enqueue'
  release.resolve()
  await Promise.all([first, saving])
  expect(f.saved()).toHaveLength(1)
  expect(f.saved()).toMatchObject([server('shown')])
})

it('captures manifest request and approval state before asynchronous discovery', async () => {
  const f = fixture()
  const input = (await f.catalog.listServers()).find(item => item.id === 'remote')!
  const entered = deferred<void>()
  const result = deferred<McpCatalogDiscovery>()
  f.discover.mockImplementationOnce(() => { entered.resolve(); return result.promise })
  const refreshing = f.catalog.refreshManifest(input)
  await entered.promise
  input.name = 'changed by caller'
  input.approvedToolNames.push('unreviewed')
  result.resolve({ tools: [], resources: [], prompts: [] })
  const refreshed = await refreshing
  expect(refreshed).toMatchObject({ name: 'remote', approvedToolNames: [] })
  expect(f.saved()[0]).toMatchObject({ name: 'remote', approvedToolNames: [] })
})

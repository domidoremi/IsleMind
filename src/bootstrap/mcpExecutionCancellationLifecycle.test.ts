import { callMcpTool } from './mcpExecutionRuntime'
import { createMcpClientAdapter, type McpClientAdapter } from '@/modules/integrations'
import type { McpServerConfig } from '@/types/mcpContracts'

let mockClient: McpClientAdapter

jest.mock('./mcpCatalog', () => ({
  mcpClient: {
    executeTool: (...args: Parameters<McpClientAdapter['executeTool']>) => mockClient.executeTool(...args),
    invalidate: (...args: Parameters<McpClientAdapter['invalidate']>) => mockClient.invalidate(...args),
  },
  resolveBuiltInCapabilityAdapter: () => undefined,
}))
jest.mock('./taskRuntime', () => ({ createTaskRuntime: () => ({ getTask: jest.fn() }) }))
jest.mock('./contextArtifactRuntime', () => ({ contextArtifactRuntime: {} }))
// Output truncation belongs to the unrelated assistant runtime. Keep the remote
// call, execution policy, client adapter, and HTTP transport real in this suite.
jest.mock('@/modules/assistant-runtime', () => ({
  createToolOutputContextPolicy: () => ({ truncate: jest.fn() }),
}))
jest.mock('@/services/runtimeHealthLog', () => ({ logMcpOperation: async () => undefined }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

const server: McpServerConfig = {
  id: 'remote', name: 'Remote', url: 'https://example.invalid/mcp', transport: 'streamable-http',
  enabled: true, status: 'connected', manifestTtlMs: 60000, createdAt: 10, updatedAt: 10,
  tools: [{ name: 'inspect', description: 'Inspect', permission: 'read-only', serverId: 'remote', enabled: true }],
  resources: [], prompts: [], approvedToolNames: ['inspect'],
}

function fixture() {
  mockClient = createMcpClientAdapter()
  const pending = new Map<string, { started: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>>; signal?: AbortSignal }>()
  let negotiations = 0
  let failNextList = false
  const failure = new Error('Synthetic remote failure')
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    const respond = (result: Record<string, unknown>) => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
    }) as unknown as Response
    if (request.method === 'server/discover') {
      negotiations += 1
      return respond({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } })
    }
    if (request.method === 'tools/list') {
      const tools = failNextList ? null : []
      failNextList = false
      return respond({ tools })
    }
    if (request.method !== 'tools/call') throw new Error(`Unexpected MCP request: ${request.method}`)
    const label = request.params.arguments.label
    const held = pending.get(label)
    if (held) {
      held.signal = init?.signal ?? undefined
      held.started.resolve()
      // Model a response that reaches the caller after cancellation.
      await held.release.promise
    }
    if (label === 'failure') throw failure
    return respond({ content: [{ type: 'text', text: label }] })
  })
  return {
    hold(label: string) {
      const held = { started: deferred<void>(), release: deferred<void>(), signal: undefined as AbortSignal | undefined }
      pending.set(label, held)
      return held
    },
    negotiations: () => negotiations,
    failDiscovery: () => { failNextList = true },
    async dispose() {
      for (const held of pending.values()) held.release.resolve()
      mockClient.reconcile([])
      fetch.mockRestore()
    },
  }
}

it.each([true, false])('requires the saved tool approval separately from per-call confirmation (skipApproval=%s)', async skipApproval => {
  const f = fixture()
  try {
    const approve = jest.fn(async () => true)
    const unapproved = { ...server, approvedToolNames: [], tools: [{ ...server.tools[0], permission: 'read-write' as const }] }
    const result = await callMcpTool(unapproved, 'inspect', {}, approve, { skipApproval })
    expect(result.observation).toMatchObject({ ok: false, status: 'skipped', errorCode: 'tool_unavailable' })
    expect(approve).not.toHaveBeenCalled()
    expect(f.negotiations()).toBe(0)
  } finally {
    await f.dispose()
  }
})

it('keeps a replacement alive when an invalidated tool call reaches the bootstrap catch late', async () => {
  const f = fixture()
  const old = f.hold('old')
  const replacement = f.hold('replacement')
  const staleCall = callMcpTool(server, 'inspect', { label: 'old' })
  let nextCall: ReturnType<typeof callMcpTool> | undefined
  try {
    await old.started.promise
    mockClient.invalidate(server)
    expect(old.signal?.aborted).toBe(true)
    nextCall = callMcpTool(server, 'inspect', { label: 'replacement' })
    await replacement.started.promise
    old.release.resolve()
    expect((await staleCall).observation).toMatchObject({ ok: false, errorCode: 'cancelled' })
    expect(replacement.signal?.aborted).toBe(false)

    replacement.release.resolve()
    expect((await nextCall).observation).toMatchObject({ ok: true, output: 'replacement' })
    expect((await callMcpTool(server, 'inspect', { label: 'next' })).observation.ok).toBe(true)
    expect(f.negotiations()).toBe(2)
  } finally {
    await f.dispose()
    await Promise.allSettled([staleCall, nextCall])
  }
})

it('does not cancel another tool call or discard the session when only one caller cancels', async () => {
  const f = fixture()
  const cancelled = f.hold('cancelled')
  const concurrent = f.hold('concurrent')
  const caller = new AbortController()
  await mockClient.discover(server)
  const firstCall = callMcpTool(server, 'inspect', { label: 'cancelled' }, undefined, { signal: caller.signal })
  const otherCall = callMcpTool(server, 'inspect', { label: 'concurrent' })
  try {
    await Promise.all([cancelled.started.promise, concurrent.started.promise])
    caller.abort(new Error('Synthetic caller cancellation'))
    cancelled.release.resolve()
    expect((await firstCall).observation).toMatchObject({ ok: false, errorCode: 'cancelled' })
    expect(concurrent.signal?.aborted).toBe(false)

    concurrent.release.resolve()
    expect((await otherCall).observation).toMatchObject({ ok: true, output: 'concurrent' })
    expect((await callMcpTool(server, 'inspect', { label: 'next' })).observation.ok).toBe(true)
    expect(f.negotiations()).toBe(1)
  } finally {
    await f.dispose()
    await Promise.allSettled([firstCall, otherCall])
  }
})

it('still invalidates the session after an ordinary remote call failure', async () => {
  const f = fixture()
  try {
    const result = await callMcpTool(server, 'inspect', { label: 'failure' })
    expect(result.observation).toMatchObject({ ok: false, errorCode: 'execution_failed' })
    expect((await callMcpTool(server, 'inspect', { label: 'next' })).observation.ok).toBe(true)
    expect(f.negotiations()).toBe(2)
  } finally {
    await f.dispose()
  }
})

it.each(['same endpoint', 'new endpoint'] as const)(
  'keeps a replacement at the %s alive when an ordinary failure reaches the bootstrap late',
  async endpoint => {
    const f = fixture()
    const replacement = f.hold('replacement')
    const adapterRejected = deferred<void>()
    const forwardFailure = deferred<void>()
    const execute = mockClient.executeTool
    jest.spyOn(mockClient, 'executeTool').mockImplementationOnce(async input => {
      try {
        return await execute(input)
      } catch (error) {
        // The real adapter has already released its operation. Hold only the
        // error delivery to the application policy and bootstrap catch.
        adapterRejected.resolve()
        await forwardFailure.promise
        throw error
      }
    })
    const staleCall = callMcpTool(server, 'inspect', { label: 'failure' })
    let nextCall: ReturnType<typeof callMcpTool> | undefined
    const nextServer = endpoint === 'new endpoint'
      ? { ...server, url: 'https://example.invalid/replacement' }
      : server
    try {
      await adapterRejected.promise
      // Also exercise a new generation with identical configuration (ABA).
      mockClient.invalidate(server)
      nextCall = callMcpTool(nextServer, 'inspect', { label: 'replacement' })
      await replacement.started.promise
      forwardFailure.resolve()
      expect((await staleCall).observation).toMatchObject({ ok: false, errorCode: 'execution_failed' })
      expect(replacement.signal?.aborted).toBe(false)

      replacement.release.resolve()
      expect((await nextCall).observation).toMatchObject({ ok: true, output: 'replacement' })
      expect((await callMcpTool(nextServer, 'inspect', { label: 'next' })).observation.ok).toBe(true)
      expect(f.negotiations()).toBe(2)
    } finally {
      forwardFailure.resolve()
      await f.dispose()
      await Promise.allSettled([staleCall, nextCall])
    }
  },
)

it('does not invalidate a new client when an older tool fails after discovery evicts its cached client', async () => {
  const f = fixture()
  const old = f.hold('failure')
  const replacement = f.hold('replacement')
  const staleCall = callMcpTool(server, 'inspect', { label: 'failure' })
  let nextCall: ReturnType<typeof callMcpTool> | undefined
  try {
    await old.started.promise
    f.failDiscovery()
    await expect(mockClient.discover(server)).rejects.toThrow('MCP tools/list returned an invalid list.')
    expect(old.signal?.aborted).toBe(false)
    nextCall = callMcpTool(server, 'inspect', { label: 'replacement' })
    await replacement.started.promise

    old.release.resolve()
    expect((await staleCall).observation).toMatchObject({ ok: false, errorCode: 'execution_failed' })
    expect(replacement.signal?.aborted).toBe(false)
    replacement.release.resolve()
    expect((await nextCall).observation).toMatchObject({ ok: true, output: 'replacement' })
    expect((await callMcpTool(server, 'inspect', { label: 'next' })).observation.ok).toBe(true)
    expect(f.negotiations()).toBe(2)
  } finally {
    await f.dispose()
    await Promise.allSettled([staleCall, nextCall])
  }
})

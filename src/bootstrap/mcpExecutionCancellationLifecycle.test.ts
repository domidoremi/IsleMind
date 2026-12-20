import { callMcpTool } from './mcpExecutionRuntime'
import { createMcpClientAdapter, type McpClientAdapter } from '@/modules/integrations/mcpClientAdapter'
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
  resources: [], prompts: [], approvedToolNames: [],
}

function fixture() {
  mockClient = createMcpClientAdapter()
  const pending = new Map<string, { started: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>>; signal?: AbortSignal }>()
  let negotiations = 0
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
    if (request.method === 'tools/list') return respond({ tools: [] })
    if (request.method !== 'tools/call') throw new Error(`Unexpected MCP request: ${request.method}`)
    const label = request.params.arguments.label
    if (label === 'failure') throw failure
    const held = pending.get(label)
    if (held) {
      held.signal = init?.signal ?? undefined
      held.started.resolve()
      // Model a response that reaches the caller after cancellation.
      await held.release.promise
    }
    return respond({ content: [{ type: 'text', text: label }] })
  })
  return {
    hold(label: string) {
      const held = { started: deferred<void>(), release: deferred<void>(), signal: undefined as AbortSignal | undefined }
      pending.set(label, held)
      return held
    },
    negotiations: () => negotiations,
    async dispose() {
      for (const held of pending.values()) held.release.resolve()
      mockClient.reconcile([])
      fetch.mockRestore()
    },
  }
}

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

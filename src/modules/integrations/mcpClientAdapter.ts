import { asTaskId } from '@/core'

import { parseToolArguments, type ExternalToolExecutionResult } from './contracts'
import type {
  McpCatalogDiscovery,
  McpCatalogOperationOptions,
  McpCatalogServer,
  McpCatalogTool,
} from './mcpCatalogPolicy'
import {
  createMcpHttpClient,
  createMcpHttpToolClient,
  createMcpToolRequestHeaders,
  type McpHttpClient,
  type McpHttpRequestOptions,
  type McpNegotiatedProtocolVersion,
  validateMcpToolRequestHeaderSchema,
} from './mcpHttpClient'
import { createMcpToolAdapter } from './mcpToolAdapter'

const MCP_DISCOVERY_FAILURE_CLEANUP_GRACE_MS = 250

export type McpClientServer = Pick<
  McpCatalogServer,
  'id' | 'url' | 'transport' | 'status' | 'version'
>

export type McpClientTool = Pick<
  McpCatalogTool,
  'name' | 'description' | 'inputSchema' | 'permission' | 'serverId' | 'enabled'
>

export type McpClientDiscovery = McpCatalogDiscovery & {
  protocolVersion?: McpNegotiatedProtocolVersion
}
export type McpClientOperationOptions = McpCatalogOperationOptions

export interface McpClientToolExecutionInput {
  server: McpClientServer
  tool: McpClientTool
  arguments: Record<string, unknown>
  signal: AbortSignal
  taskId: string
  startedAt: number
}

export interface McpClientAdapter {
  discover(server: McpClientServer, options?: McpClientOperationOptions): Promise<McpClientDiscovery>
  executeTool(input: McpClientToolExecutionInput): Promise<ExternalToolExecutionResult>
  invalidate(server: Pick<McpClientServer, 'id'>): void
  reconcile(servers: readonly McpClientServer[]): void
}

/** Owns reusable MCP HTTP clients, Streamable HTTP sessions, and remote protocol dispatch. */
export function createMcpClientAdapter(): McpClientAdapter {
  type ClientEntry = {
    url: string
    transport: McpClientServer['transport']
    client: McpHttpClient
  }
  type Operation = {
    serverId: string
    url: string
    transport: McpClientServer['transport']
    controller: AbortController
  }
  const clients = new Map<string, ClientEntry>()
  const operations = new Set<Operation>()

  const detachOwners = (entries: readonly [string, ClientEntry][], pending: readonly Operation[]) => {
    for (const [id, entry] of entries) {
      if (clients.get(id) === entry) clients.delete(id)
    }
    for (const operation of pending) operations.delete(operation)
    // Publish replacements before notifying abort listeners, which can synchronously reenter.
    return () => {
      const reason = new Error('The MCP server connection was invalidated.')
      reason.name = 'AbortError'
      for (const operation of pending) operation.controller.abort(reason)
      for (const [, entry] of entries) entry.client.clearSession()
    }
  }

  const invalidate = (server: Pick<McpClientServer, 'id'>): void => {
    const notify = detachOwners(
      [...clients].filter(([id]) => id === server.id),
      [...operations].filter(operation => operation.serverId === server.id),
    )
    notify()
  }

  const reconcile = (servers: readonly McpClientServer[]): void => {
    const isRetained = (id: string, entry: Pick<ClientEntry, 'url' | 'transport'>) => {
      const server = servers.find(item => item.id === id)
      return server?.url === entry.url && server.transport === entry.transport
    }
    // SSE clients are not cached, but their in-flight operations still have owners.
    const notify = detachOwners(
      [...clients].filter(([id, entry]) => !isRetained(id, entry)),
      [...operations].filter(operation => !isRetained(operation.serverId, operation)),
    )
    notify()
  }

  const beginOperation = (server: McpClientServer, callerSignal?: AbortSignal) => {
    throwIfAborted(callerSignal)
    if (server.transport !== 'sse' && server.transport !== 'streamable-http') {
      throw new Error(`MCP transport ${server.transport} is not HTTP-capable.`)
    }
    const isCompatible = (entry: Pick<ClientEntry, 'url' | 'transport'>) => (
      entry.url === server.url && entry.transport === server.transport
    )
    const existing = clients.get(server.id)
    const compatibleClient = existing && isCompatible(existing) ? existing.client : undefined
    const client = compatibleClient ?? createMcpHttpClient({
      id: server.id, url: server.url, transport: server.transport,
    })
    const notify = detachOwners(
      existing && !compatibleClient ? [[server.id, existing]] : [],
      [...operations].filter(operation => operation.serverId === server.id && !isCompatible(operation)),
    )
    if (!compatibleClient && server.transport === 'streamable-http') {
      clients.set(server.id, { url: server.url, transport: server.transport, client })
    }
    const controller = new AbortController()
    const operation = { serverId: server.id, url: server.url, transport: server.transport, controller }
    const abortFromCaller = () => controller.abort(callerSignal?.reason)
    operations.add(operation)
    callerSignal?.addEventListener('abort', abortFromCaller, { once: true })
    if (callerSignal?.aborted) abortFromCaller()
    // The latest reentrant call may supersede this owner; never overwrite it on return.
    notify()
    const ownsFailure = (error: unknown) => (
      !controller.signal.aborted
      && !(error instanceof Error && error.name === 'AbortError')
      && operations.has(operation)
      && clients.get(operation.serverId)?.client === client
    )
    return {
      client,
      controller,
      discardDiscoveryFailure(error: unknown) {
        // Other scopes can finish on this captured client. Only future calls
        // need a fresh negotiation; do not clear their session or signal.
        if (ownsFailure(error)) clients.delete(operation.serverId)
      },
      invalidateFailure(error: unknown) {
        if (ownsFailure(error)) invalidate({ id: operation.serverId })
      },
      release() {
        operations.delete(operation)
        callerSignal?.removeEventListener('abort', abortFromCaller)
      },
    }
  }

  const ensureSession = async (
    server: McpClientServer,
    client: McpHttpClient,
    signal?: AbortSignal,
  ): Promise<{
    version?: string
    protocolVersion?: McpNegotiatedProtocolVersion
    capabilities?: Readonly<Record<string, unknown>>
  }> => {
    throwIfAborted(signal)
    if (server.transport !== 'streamable-http') return { version: server.version }
    const version = (await client.initialize({ signal })) ?? server.version
    throwIfAborted(signal)
    return {
      version,
      protocolVersion: client.getNegotiatedProtocolVersion(),
      capabilities: client.getServerCapabilities(),
    }
  }

  const request = async (
    client: McpHttpClient,
    method: string,
    params: Parameters<McpHttpClient['request']>[1],
    options: McpHttpRequestOptions,
  ) => {
    throwIfAborted(options.signal)
    const response = await client.request(method, params, options)
    throwIfAborted(options.signal)
    return response
  }

  const list = async (
    client: McpHttpClient,
    method: 'tools/list' | 'resources/list' | 'prompts/list',
    options: McpHttpRequestOptions,
  ): Promise<{ items: unknown[]; ttlMs?: number }> => {
    const items: unknown[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    let ttlMs: number | undefined
    let characters = 0
    for (let page = 0; page < 16; page += 1) {
      const response = await request(client, method, cursor === undefined ? {} : { cursor }, options)
      const value = response.result[method.split('/')[0]]
      if (!Array.isArray(value)) throw new Error(`MCP ${method} returned an invalid list.`)
      characters += JSON.stringify(value).length
      if (items.length + value.length > 2048 || characters > 1024 * 1024) {
        throw new Error(`MCP ${method} exceeded the discovery size limit.`)
      }
      items.push(...value)
      if (client.getNegotiatedProtocolVersion() === '2026-07-28') {
        const hint = response.result.ttlMs
        const scope = response.result.cacheScope
        // A missing/invalid freshness hint is usable now, but not cacheable.
        // Even public results remain private to this configured server locally.
        const pageTtl = typeof hint === 'number' && Number.isFinite(hint) && hint >= 0
          && (scope === 'public' || scope === 'private') ? hint : 0
        ttlMs = Math.min(ttlMs ?? pageTtl, pageTtl)
      }
      const next = response.result.nextCursor
      if (next === undefined) return { items, ttlMs }
      if (typeof next !== 'string' || !next || next.length > 4096 || cursors.has(next)) {
        throw new Error(`MCP ${method} returned an invalid or repeated pagination cursor.`)
      }
      cursors.add(next)
      cursor = next
    }
    throw new Error(`MCP ${method} exceeded the discovery page limit.`)
  }

  return {
    async discover(server, options = {}) {
      const operation = beginOperation(server, options.signal)
      const { client, controller: { signal: ownerSignal } } = operation
      try {
        // Abort siblings on the first list failure and bound the time spent awaiting
        // cleanup. The HTTP client still discards any response that arrives late.
        const listFailure = new AbortController()
        const signal = AbortSignal.any([ownerSignal, listFailure.signal])
        const listOptions = { signal, ownerSignal }
        const negotiation = await ensureSession(server, client, signal)
        throwIfAborted(signal)
        const shouldList = (capability: 'tools' | 'resources' | 'prompts') => (
          negotiation.capabilities === undefined || capability in negotiation.capabilities
        )
        const pendingLists = [
          shouldList('tools') ? list(client, 'tools/list', listOptions) : { items: [] },
          shouldList('resources') ? list(client, 'resources/list', listOptions) : { items: [] },
          shouldList('prompts') ? list(client, 'prompts/list', listOptions) : { items: [] },
        ]
        let lists: Awaited<ReturnType<typeof list>>[]
        try {
          lists = await Promise.all(pendingLists)
        } catch (error) {
          operation.discardDiscoveryFailure(error)
          listFailure.abort(error)
          await waitForMcpDiscoverySiblingCleanup(pendingLists, ownerSignal)
          throw error
        }
        const [tools, resources, prompts] = lists.map(result => result.items)
        const freshnessHints = lists.flatMap(result => 'ttlMs' in result && result.ttlMs !== undefined ? [result.ttlMs] : [])
        throwIfAborted(signal)
        let compatibleTools = tools
        if (negotiation.protocolVersion === '2026-07-28') {
          compatibleTools = tools.filter((tool) => {
            if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return true
            try {
              validateMcpToolRequestHeaderSchema((tool as { inputSchema?: unknown }).inputSchema)
              return true
            } catch {
              return false
            }
          })
        }
        return {
          version: negotiation.version,
          protocolVersion: negotiation.protocolVersion,
          ...(freshnessHints.length ? { ttlMs: Math.min(...freshnessHints) } : {}),
          tools: compatibleTools,
          resources,
          prompts,
        }
      } catch (error) {
        throwIfAborted(ownerSignal)
        operation.discardDiscoveryFailure(error)
        throw error
      } finally {
        operation.release()
      }
    },

    async executeTool(input) {
      const operation = beginOperation(input.server, input.signal)
      const { client, controller: { signal } } = operation
      try {
        await ensureSession(input.server, client, signal)
        throwIfAborted(signal)
        const httpServer = {
          id: input.server.id,
          url: input.server.url,
          transport: input.server.transport === 'streamable-http' ? 'streamable-http' as const : 'sse' as const,
        }
        const adapter = createMcpToolAdapter(
          input.tool,
          createMcpHttpToolClient(
            httpServer,
            client,
            client.getNegotiatedProtocolVersion() === '2026-07-28'
              ? (argumentsValue) => createMcpToolRequestHeaders(input.tool.inputSchema, argumentsValue)
              : undefined,
          ),
          {
            connectionStatus: input.server.status,
            startedAt: input.startedAt,
          },
        )
        const result = await adapter.execute({
          taskId: asTaskId(input.taskId),
          tool: adapter.definition,
          arguments: parseToolArguments(input.arguments),
        }, { signal })
        throwIfAborted(signal)
        return result
      } catch (error) {
        if (input.server.transport === 'streamable-http') operation.invalidateFailure(error)
        throw error
      } finally {
        operation.release()
      }
    },

    invalidate,
    reconcile,
  }
}

async function waitForMcpDiscoverySiblingCleanup(
  pendingLists: readonly unknown[],
  ownerSignal: AbortSignal,
): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  let ownerAbort: (() => void) | undefined
  const cleanupOrDeadline = new Promise<void>((resolve) => {
    ownerAbort = () => resolve()
    ownerSignal.addEventListener('abort', ownerAbort, { once: true })
    timeout = setTimeout(resolve, MCP_DISCOVERY_FAILURE_CLEANUP_GRACE_MS)
    if (ownerSignal.aborted) resolve()
  })
  try {
    await Promise.race([Promise.allSettled(pendingLists), cleanupOrDeadline])
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
    if (ownerAbort) ownerSignal.removeEventListener('abort', ownerAbort)
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason !== undefined) throw signal.reason
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  throw error
}

import { createMcpHttpClient } from './mcpHttpClient'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

function fixture(mode: 'latest' | 'legacy', holdReplacement: boolean, firstDiscovery?: Promise<void>) {
  const oldStarted = deferred<void>()
  const releaseOld = deferred<void>()
  const replacementStarted = deferred<void>()
  const releaseReplacement = deferred<void>()
  const requests: { method: string; name?: string; sessionId?: string }[] = []
  let negotiations = 0
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    requests.push({
      method: request.method, name: request.params.name,
      sessionId: (init?.headers as Record<string, string>)['Mcp-Session-Id'],
    })
    const respond = (result: Record<string, unknown>, sessionId?: string) => ({
      ok: true, status: 200,
      headers: { get: (name: string) => name.toLowerCase() === 'mcp-session-id' ? sessionId ?? null : null },
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
    }) as unknown as Response
    if (request.method === 'server/discover') {
      negotiations += 1
      if (negotiations === 1 && firstDiscovery) await firstDiscovery
      if (negotiations === 2) {
        replacementStarted.resolve()
        if (holdReplacement) await releaseReplacement.promise
      }
      if (mode === 'legacy') {
        return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' } as unknown as Response
      }
      return respond({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } })
    }
    if (request.method === 'initialize') {
      return respond({ protocolVersion: '2025-03-26', capabilities: { tools: {} } }, `session-${negotiations}`)
    }
    if (request.method === 'notifications/initialized') return respond({})
    if (request.method !== 'tools/call') throw new Error(`Unexpected MCP request: ${request.method}`)
    if (request.params.name === 'old') {
      oldStarted.resolve()
      await releaseOld.promise
    }
    if (request.params.name === 'old' || request.params.name === 'expire') {
      return {
        ok: true, status: 200, headers: { get: () => null },
        text: async () => JSON.stringify({
          jsonrpc: '2.0', id: request.id,
          error: { code: -32000, message: 'No valid session ID provided' },
        }),
      } as unknown as Response
    }
    return respond({ content: [{ type: 'text', text: 'ready' }] })
  }
  const client = createMcpHttpClient({
    id: 'remote', url: 'https://example.invalid/mcp', transport: 'streamable-http',
  }, { fetch })
  const call = (name: string) => client.request('tools/call', { name, arguments: {} })
  return {
    client, call, requests, oldStarted, releaseOld, replacementStarted, releaseReplacement,
    negotiations: () => negotiations,
  }
}

describe.each(['latest', 'legacy'] as const)('%s MCP negotiation ownership', mode => {
  it('retries once for waiting callers when the cancelled owner transport stays pending', async () => {
    const held = deferred<void>()
    const f = fixture(mode, false, held.promise)
    const controller = new AbortController()
    const reason = new Error('stop discovery')
    const owner = f.client.initialize({ signal: controller.signal })
    const waiter = f.client.initialize()
    expect(f.negotiations()).toBe(1)
    controller.abort(reason)
    const newcomer = f.client.initialize({ signal: new AbortController().signal })
    try {
      await expect(owner).rejects.toBe(reason)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(f.negotiations()).toBe(2)
      await Promise.all([waiter, newcomer])
    } finally {
      held.resolve()
      await Promise.allSettled([owner, waiter, newcomer])
    }
    await f.call('read')
    expect(f.negotiations()).toBe(2)
    expect(f.requests.filter(request => request.method === 'initialize')).toHaveLength(mode === 'legacy' ? 1 : 0)
    expect(f.requests.at(-1)?.sessionId).toBe(mode === 'legacy' ? 'session-2' : undefined)
  })

  it('keeps the original negotiation when only a waiting caller cancels', async () => {
    const held = deferred<void>()
    const f = fixture(mode, false, held.promise)
    const owner = f.client.initialize()
    const controller = new AbortController()
    const waiter = f.client.initialize({ signal: controller.signal })
    const reason = new Error('leave shared discovery')
    controller.abort(reason)
    try {
      await expect(waiter).rejects.toBe(reason)
    } finally {
      held.resolve()
      await owner
    }
    await f.call('read')
    expect(f.negotiations()).toBe(1)
  })

  it.each([false, true])('preserves a replacement when an old failure arrives (pending: %s)', async pending => {
    const f = fixture(mode, pending)
    await f.client.initialize()
    const old = f.call('old').then(
      value => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    )
    let replacement: ReturnType<typeof f.client.initialize> | undefined
    try {
      await f.oldStarted.promise
      await expect(f.call('expire')).rejects.toThrow('No valid session ID provided')
      expect(f.client.getNegotiatedProtocolVersion()).toBeUndefined()

      replacement = f.client.initialize()
      await f.replacementStarted.promise
      if (!pending) await replacement

      f.releaseOld.resolve()
      expect((await old).error).toMatchObject({ message: 'No valid session ID provided' })
      if (!pending) {
        expect(f.client.getNegotiatedProtocolVersion()).toBe(mode === 'latest' ? '2026-07-28' : '2025-03-26')
      }
      f.releaseReplacement.resolve()
      await replacement
      await expect(f.call('read')).resolves.toMatchObject({ result: { content: [{ text: 'ready' }] } })

      expect(f.negotiations()).toBe(2)
      expect(f.requests.filter(request => request.method === 'tools/call').map(request => request.name))
        .toEqual(['old', 'expire', 'read'])
      expect(f.requests.at(-1)?.sessionId).toBe(mode === 'legacy' ? 'session-2' : undefined)
    } finally {
      f.releaseOld.resolve()
      f.releaseReplacement.resolve()
      await Promise.allSettled([old, replacement])
    }
  })
})

it.each(['tools/list', 'tools/call'])('stops waiting for %s headers on abort and discards the late response', async method => {
  const started = deferred<void>()
  const pending = deferred<Response>()
  const fetch = jest.fn(() => { started.resolve(); return pending.promise })
  const client = createMcpHttpClient({
    id: 'remote', url: 'https://example.invalid/mcp', transport: 'sse',
  }, { fetch })
  const controller = new AbortController()
  const reason = new Error('cancel request')
  const cancel = jest.fn().mockRejectedValue(new Error('already closed'))
  const late = Object.assign(new Response(), { text: jest.fn() })
  Object.defineProperty(late, 'body', { value: { cancel } })
  const result = client.request(method, method === 'tools/call' ? { name: 'inspect', arguments: {} } : {}, {
    signal: controller.signal,
  }).catch((error: unknown) => error)
  await started.promise
  controller.abort(reason)
  try {
    const nextTurn = new Promise<void>(resolve => setImmediate(resolve))
    expect(await Promise.race([result, nextTurn])).toBe(reason)
  } finally {
    pending.resolve(late)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(late.text).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('stops a stalled MCP response read when the caller cancels without replaying the request', async () => {
  const started = deferred<void>()
  const body = deferred<string>()
  const fetch = jest.fn(async () => Object.assign(new Response(), {
    text: () => { started.resolve(); return body.promise },
  }))
  const client = createMcpHttpClient({
    id: 'remote', url: 'https://example.invalid/mcp', transport: 'sse',
  }, { fetch })
  const controller = new AbortController()
  const reason = new Error('cancel list')
  const result = client.request('tools/list', {}, { signal: controller.signal }).catch(error => error)
  await started.promise
  controller.abort(reason)
  try {
    const nextTurn = new Promise<void>(resolve => setImmediate(resolve))
    expect(await Promise.race([result, nextTurn])).toBe(reason)
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    body.resolve('')
    await result
  }
})

it.each(['declared', 'streamed'] as const)('reports a %s MCP size violation without waiting for cancellation', async mode => {
  const cleanup = deferred<void>()
  const cancel = jest.fn(() => cleanup.promise)
  const size = 4 * 1024 * 1024 + 1
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { if (mode === 'streamed') controller.enqueue(new Uint8Array(size)) },
    cancel,
  })
  const response = new Response(null, mode === 'declared' ? { headers: { 'Content-Length': String(size) } } : {})
  Object.defineProperty(response, 'body', { value: stream })
  const fetch = jest.fn(async () => response)
  const client = createMcpHttpClient({
    id: 'remote', url: 'https://example.invalid/mcp', transport: 'sse',
  }, { fetch })
  const result = client.request('tools/list', {})
  try {
    const nextTurn = new Promise<void>(resolve => setImmediate(resolve))
    await expect(Promise.race([result, nextTurn])).rejects.toThrow('MCP response exceeds the byte limit.')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(stream.locked).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    cleanup.resolve()
  }
})

it('cancels a pending stream read and releases its lock without waiting for the underlying source', async () => {
  const started = deferred<void>()
  const cleanup = deferred<void>()
  const cancel = jest.fn(() => cleanup.promise)
  const stream = new ReadableStream<Uint8Array>({ pull: () => started.resolve(), cancel }, { highWaterMark: 0 })
  const response = new Response()
  Object.defineProperty(response, 'body', { value: stream })
  const client = createMcpHttpClient({
    id: 'remote', url: 'https://example.invalid/mcp', transport: 'sse',
  }, { fetch: async () => response })
  const controller = new AbortController()
  const result = client.request('tools/list', {}, { signal: controller.signal })
  const reason = new Error('cancel stream')
  try {
    await started.promise
    expect(stream.locked).toBe(true)
    controller.abort(reason)
    await expect(result).rejects.toBe(reason)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(stream.locked).toBe(false)
  } finally {
    cleanup.resolve()
  }
})

it('releases a late discovery response after a synchronous abort during dispatch', async () => {
  const controller = new AbortController()
  const reason = new Error('stop during dispatch')
  const cancel = jest.fn().mockRejectedValue(new Error('already closed'))
  const response = Object.assign(new Response(), { text: jest.fn() })
  Object.defineProperty(response, 'body', { value: { cancel } })
  const late = deferred<Response>()
  const client = createMcpHttpClient({
    id: 'remote', url: 'https://example.invalid/mcp', transport: 'streamable-http',
  }, { fetch: async () => { controller.abort(reason); return late.promise } })
  try {
    await expect(client.initialize({ signal: controller.signal })).rejects.toBe(reason)
  } finally {
    late.resolve(response)
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(response.text).not.toHaveBeenCalled()
  expect(client.getNegotiatedProtocolVersion()).toBeUndefined()
})

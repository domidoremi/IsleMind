const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { transformTypeScriptModule } = require('./node-ts-support')

const root = path.resolve(__dirname, '..')
const originalResolve = Module._resolveFilename
const originalLoad = Module._load
const originalFetch = global.fetch
const savedValues = []
let persistedMcpServers = []
const UNSAFE_SESSION_MARKER = 'sk-mcp-session-header-must-not-leak'

registerTypeScriptSupport()

const {
  createMcpClientAdapter,
} = require('../src/modules/integrations/mcpClientAdapter.ts')
const {
  createMcpHttpClient,
  createMcpHttpToolClient,
  createMcpToolRequestHeaders,
} = require('../src/modules/integrations/mcpHttpClient.ts')
const {
  createMcpToolAdapter,
} = require('../src/modules/integrations/mcpToolAdapter.ts')

function registerTypeScriptSupport() {
  if (!require.extensions['.ts']?.isMcpClientTransportHook) {
    Module._resolveFilename = function resolveAlias(request, parent, isMain, options) {
      if (request.startsWith('@/')) {
        return originalResolve.call(this, path.join(root, 'src', request.slice(2)), parent, isMain, options)
      }
      return originalResolve.call(this, request, parent, isMain, options)
    }

    const hook = function compileTypeScript(module, filename) {
      const source = fs.readFileSync(filename, 'utf8')
      module._compile(transformTypeScriptModule(source, filename), filename)
    }
    hook.isMcpClientTransportHook = true
    require.extensions['.ts'] = hook
    require.extensions['.tsx'] = hook
  }

  Module._load = function loadWithMcpClientMocks(request, parent, isMain) {
    if (request === 'expo-crypto') {
      return {
        CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
        CryptoEncoding: { HEX: 'hex' },
        digestStringAsync: async (_algorithm, value) => createHash('sha256').update(value).digest('hex'),
      }
    }
    if (request === 'expo-sqlite') {
      return {
        openDatabaseAsync: async () => {
          throw new Error('expo-sqlite is unavailable in the Node MCP client harness')
        },
      }
    }
    if (request === '@/bootstrap/applicationDataRecords') {
      return {
        readApplicationDataRecord: async () => persistedMcpServers,
        writeApplicationDataRecord: async (key, value) => {
          savedValues.push({ key, value })
          if (key === 'MCP_SERVERS') persistedMcpServers = value
        },
      }
    }
    if (request === '@/bootstrap/webSearchProviderRuntime') {
      return {
        builtInWebSearchPort: {
          search: async () => [],
        },
      }
    }
    if (request === '@/bootstrap/builtInWorkspaceFileRuntime') {
      return {
        builtInWorkspaceFileReadPort: {
          workspaceScopeId: 'mcp-client-read-only-workspace',
          inspect: async () => undefined,
          readText: async () => { throw new Error('workspace read is not used by the MCP client transport fixture') },
        },
        builtInWritableWorkspaceFilePort: undefined,
      }
    }
    if (request === '@/i18n/service') return { st: (key) => key }
    if (request === '@/services/runtimeHealthLog') return { logMcpOperation: async () => undefined }
    return originalLoad.call(this, request, parent, isMain)
  }
}

function streamableServer(id) {
  return {
    id,
    name: `Streamable ${id}`,
    url: `https://example.test/${id}`,
    transport: 'streamable-http',
    enabled: true,
    status: 'connected',
    manifestTtlMs: 60_000,
    tools: [],
    resources: [],
    prompts: [],
    approvedToolNames: [],
    createdAt: 2_000_000_000_000,
    updatedAt: 2_000_000_000_000,
  }
}

function sseServer(id) {
  return {
    ...streamableServer(id),
    transport: 'sse',
    version: 'legacy-sse',
  }
}

function inspectTool(serverId) {
  return {
    name: 'inspect',
    permission: 'read-only',
    serverId,
    enabled: true,
  }
}

function jsonRpcResponse(result, { id = 'response', error, rawText, sessionId, status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === 'mcp-session-id' ? sessionId ?? null : null },
    text: async () => rawText !== undefined
      ? rawText
      : result === undefined && error === undefined
        ? ''
        : JSON.stringify({
            jsonrpc: '2.0',
            id,
            ...(error === undefined ? { result } : { error }),
          }),
  }
}

async function testMcpResponseBoundaries() {
  const server = { id: 'response-boundary', url: 'https://mcp.example.test/tools', transport: 'sse' }
  const options = { signal: new AbortController().signal }
  const clientFor = (fetch) => createMcpHttpClient(server, { requestId: () => 'expected-id', fetch })
  for (const payload of [
    { jsonrpc: '2.0', id: 'other-id', result: {} },
    { jsonrpc: '1.0', id: 'expected-id', result: {} },
    { jsonrpc: '2.0', id: 'expected-id', result: [], },
    { jsonrpc: '2.0', id: 'expected-id', result: {}, error: { code: -32603, message: 'invalid combination' } },
    { jsonrpc: '2.0', id: 'expected-id' },
  ]) {
    const client = clientFor(async () => jsonRpcResponse(undefined, { rawText: JSON.stringify(payload) }))
    await assert.rejects(client.request('tools/list', {}, options), /invalid response/i,
      'unmatched or malformed JSON-RPC messages cannot become successful MCP results')
  }
  const event = (id, result) => `data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`
  const interleaved = clientFor(async () => jsonRpcResponse(undefined, { rawText:
    'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'
    + event('expected-id', { tools: [{ name: 'matched' }] })
    + event('another-id', { tools: [{ name: 'must-not-be-used' }] }),
  }))
  assert.deepEqual((await interleaved.request('tools/list', {}, options)).result.tools, [{ name: 'matched' }],
    'SSE response selection correlates IDs rather than taking the final message')

  const failedTool = createMcpToolAdapter(inspectTool(server.id), createMcpHttpToolClient(server,
    clientFor(async () => jsonRpcResponse({
      isError: true, content: [{ type: 'text', text: 'The requested file was not found.' }],
    }, { id: 'expected-id' }))))
  const failed = await failedTool.execute({ taskId: 'task-error-result', tool: failedTool.definition, arguments: {} }, options)
  assert.equal(failed.observation.ok, false, 'an MCP isError result remains a failed tool execution')
  assert.equal(failed.observation.errorCode, 'execution_failed')
  assert.equal(failed.observation.status, 'error')
  assert.match(failed.observation.output, /file was not found/, 'bounded error content remains available for diagnosis')

  let cancelled = 0
  const oversized = clientFor(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(3 * 1024 * 1024))
      controller.enqueue(new Uint8Array(3 * 1024 * 1024))
    },
    cancel() { cancelled += 1 },
  })))
  await assert.rejects(oversized.request('tools/list', {}, options), /byte limit/i)
  assert.equal(cancelled, 1, 'oversized streaming bodies are cancelled instead of buffered without a bound')
  const oversizedText = clientFor(async () => jsonRpcResponse(undefined, { rawText: 'x'.repeat(4 * 1024 * 1024 + 1) }))
  await assert.rejects(oversizedText.request('tools/list', {}, options), /byte limit/i,
    'the non-streaming fallback rejects oversized text before JSON parsing')

  const encoded = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 'expected-id', result: { text: '你好' } }))
  const splitUtf8 = clientFor(async () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of encoded) controller.enqueue(new Uint8Array([byte]))
      controller.close()
    },
  })))
  assert.equal((await splitUtf8.request('tools/list', {}, options)).result.text, '你好',
    'bounded streaming preserves multibyte text split across chunks')

  const http = require('node:http')
  let redirectedRequests = 0
  const listener = http.createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(307, { Location: '/target' })
    } else {
      redirectedRequests += 1
      response.writeHead(200)
    }
    response.end()
  })
  try {
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
    const redirectClient = createMcpHttpClient({ ...server, url: `http://127.0.0.1:${listener.address().port}/redirect` }, { fetch: originalFetch })
    await assert.rejects(redirectClient.request('tools/call', { name: 'inspect', arguments: {} }, options))
    assert.equal(redirectedRequests, 0, 'a POST redirect must not forward arguments or repeat a tool call at another endpoint')
  } finally {
    listener.closeAllConnections()
    await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()))
  }
}

async function runAdapterTests() {
  await testMcpResponseBoundaries()
  await testPagedDiscoveryAndBrokenStream()
  await testDiscoveryFailureCleanup()
  await testInvalidatedOperationLifecycle()
  await testReentrantOperationOwnership()
  console.log('MCP client adapter tests passed (5 groups)')
}

async function run() {
  await runAdapterTests()
  const { callMcpTool } = require('../src/bootstrap/mcpExecutionRuntime.ts')
  const { refreshMcpManifest, saveMcpServers } = require('../src/bootstrap/mcpCatalog.ts')
  const requests = []
  const sessionsByServerId = new Map()
  const parallelListResolvers = new Map()
  let expiredLegacyToolCallCount = 0
  let jsonRpcExpiredLegacyToolCallCount = 0
  let applicationJsonRpcErrorCount = 0
  let cancelEstablishedSessionList = false
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    const jsonResponse = (result, options = {}) => jsonRpcResponse(result, { ...options, id: body.id })
    const headers = init.headers ?? {}
    const sessionId = headers['Mcp-Session-Id']
    const serverId = String(url).split('/').at(-1)
    const request = {
      serverId,
      method: body.method,
      hasId: Object.hasOwn(body, 'id'),
      sessionId,
      signal: init.signal,
      arguments: body.params?.arguments,
      params: body.params,
      headers,
      protocolHeader: headers['MCP-Protocol-Version'],
      methodHeader: headers['Mcp-Method'],
      nameHeader: headers['Mcp-Name'],
    }
    requests.push(request)

    if (body.method === 'server/discover') {
      assert.equal(sessionId, undefined, 'latest discovery is stateless')
      if (serverId === 'context7') {
        return jsonResponse(undefined, {
          status: 400,
          error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        })
      }
      if (serverId === 'legacy-rpc-expired') {
        return jsonResponse(undefined, {
          status: 400,
          error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        })
      }
      if (serverId === 'legacy-expired' || serverId === 'unsafe') {
        return jsonResponse(undefined, { status: 400, rawText: '' })
      }
      if (serverId === 'learn') {
        return jsonResponse(undefined, { error: { code: -32601, message: 'Method not found' } })
      }
      if (serverId === 'modern-error') {
        return jsonResponse(undefined, {
          status: 400,
          error: {
            code: -32022,
            message: 'Unsupported protocol version',
            data: { supported: ['2026-07-28'], requested: '1900-01-01' },
          },
        })
      }
      if (serverId === 'modern-method-error') {
        return jsonResponse(undefined, {
          status: 404,
          error: { code: -32601, message: 'Method not found' },
        })
      }
      if (serverId === 'missing-version') {
        return jsonResponse({
          resultType: 'complete',
          supportedVersions: [],
          capabilities: {},
          _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'Incomplete', version: '1' } },
        })
      }
      if (
        serverId === 'cancel-latest'
        || (serverId === 'cancel-latest-shared'
          && requests.filter((item) => item.serverId === serverId && item.method === body.method).length === 1)
      ) {
        return new Promise((resolve, reject) => {
          const rejectCancelled = () => {
            const error = new Error('MCP latest discovery cancelled')
            error.name = 'AbortError'
            reject(error)
          }
          if (init.signal?.aborted) rejectCancelled()
          else init.signal?.addEventListener('abort', rejectCancelled, { once: true })
        })
      }
      return jsonResponse({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: serverId === 'tools-only'
          ? { tools: {} }
          : { tools: {}, resources: {}, prompts: {} },
        _meta: {
          'io.modelcontextprotocol/serverInfo': {
            name: `latest-${serverId}`,
            version: '2026.7.28',
          },
        },
      })
    }

    if (body.method === 'initialize') {
      assert.equal(sessionId, undefined, 'legacy initialization starts without a session header')
      assert.equal(body.params.protocolVersion, '2025-03-26', 'legacy fallback requests the current legacy protocol')
      const nextSessionId = serverId === 'unsafe'
          ? `session-unsafe\r\nAuthorization: Bearer ${UNSAFE_SESSION_MARKER}`
          : `session-${serverId}`
      if (nextSessionId) sessionsByServerId.set(serverId, nextSessionId)
      return jsonResponse({
        protocolVersion: '2025-03-26',
        serverInfo: { name: `legacy-${serverId}`, version: '2025.3.26' },
        capabilities: { tools: {}, resources: {}, prompts: {} },
      }, { sessionId: nextSessionId })
    }

    assert.equal(sessionId, sessionsByServerId.get(serverId), `${body.method} carries only a negotiated legacy session header`)
    if (body.method === 'notifications/initialized') {
      assert.equal(Object.hasOwn(body, 'id'), false, 'initialized acknowledgement is an MCP notification without a request id')
      return jsonResponse(undefined, { status: 202 })
    }
    if (serverId === 'parallel' && ['tools/list', 'resources/list', 'prompts/list'].includes(body.method)) {
      return await new Promise((resolve) => {
        parallelListResolvers.set(body.method, () => resolve(jsonResponse({ [body.method.split('/')[0]]: [] })))
      })
    }
    if (serverId === 'latest-session-cancel' && body.method === 'tools/list' && cancelEstablishedSessionList) {
      cancelEstablishedSessionList = false
      return new Promise((resolve, reject) => {
        const rejectCancelled = () => {
          const error = new Error('MCP established-session request cancelled')
          error.name = 'AbortError'
          reject(error)
        }
        if (init.signal?.aborted) rejectCancelled()
        else init.signal?.addEventListener('abort', rejectCancelled, { once: true })
      })
    }
    if (body.method === 'tools/list') {
      if (serverId === 'param-header') {
        return jsonResponse({
          tools: [{
            name: 'inspect',
            description: 'Inspect with latest parameter headers',
            inputSchema: {
              type: 'object',
              properties: {
                tenant: { type: 'string', 'x-mcp-header': 'Tenant' },
                attempt: { type: 'integer', 'x-mcp-header': 'Attempt' },
                padded: { type: 'string', 'x-mcp-header': 'Padded' },
                sentinel: { type: 'string', 'x-mcp-header': 'Sentinel' },
                context: {
                  type: 'object',
                  properties: {
                    region: { type: 'string', 'x-mcp-header': 'Region' },
                  },
                },
              },
            },
          }],
        })
      }
      if (serverId === 'invalid-header') {
        return jsonResponse({
          tools: [
            {
              name: 'inspect',
              inputSchema: { type: 'object' },
            },
            {
              name: 'invalid',
              inputSchema: {
                type: 'object',
                properties: {
                  tenant: { type: 'string', 'x-mcp-header': 'Bad Header' },
                },
              },
            },
          ],
        })
      }
      return jsonResponse({
        tools: [
          { name: 'inspect', description: 'Inspect safely', inputSchema: { type: 'object' }, permission: 'read-only', annotations: { readOnlyHint: true } },
          { name: 'browser_navigate', description: 'Navigate the controlled browser page.', inputSchema: { type: 'object' } },
        ],
      })
    }
    if (body.method === 'resources/list') return jsonResponse({ resources: [{ uri: 'mcp://example/status', name: 'Status' }] })
    if (body.method === 'prompts/list') return jsonResponse({ prompts: [{ name: 'status_prompt' }] })
    if (body.method === 'resources/read') return jsonResponse({ contents: [] })
    if (body.method === 'tools/call') {
      if (serverId === 'rpc-error' && applicationJsonRpcErrorCount++ === 0) {
        return jsonResponse(undefined, { error: { code: -32602, message: 'Invalid params' } })
      }
      if (serverId === 'legacy-rpc-expired' && jsonRpcExpiredLegacyToolCallCount++ === 0) {
        return jsonResponse(undefined, { error: { code: -32000, message: 'No valid session ID provided' } })
      }
      if (serverId === 'legacy-expired' && expiredLegacyToolCallCount++ === 0) {
        return jsonResponse(undefined, { status: 404, rawText: '' })
      }
      if (serverId === 'input-required') {
        return jsonResponse({
          resultType: 'input_required',
          inputRequests: {
            approval: { method: 'elicitation/create', params: { message: 'Approve?' } },
          },
        })
      }
      if (serverId === 'sse-notifications') {
        return jsonResponse(undefined, {
          rawText: [
            'event: message',
            'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":0.5}}',
            '',
            'event: message',
            `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'ready after progress' }] } })}`,
            '',
          ].join('\n'),
        })
      }
      return jsonResponse({ content: [{ type: 'text', text: 'ready' }] })
    }
    throw new Error(`Unexpected MCP method ${body.method}`)
  }

  try {
    const catalogDiscoveryController = new AbortController()
    persistedMcpServers = [streamableServer('catalog')]
    const refreshed = await refreshMcpManifest(persistedMcpServers[0], { signal: catalogDiscoveryController.signal })
    assert.equal(refreshed.status, 'connected', 'Streamable HTTP manifest refresh succeeds after latest discovery')
    assert.equal(refreshed.version, '2026.7.28', 'manifest refresh retains the discovered server version')
    assert.equal(refreshed.tools.length, 2, 'manifest refresh fetches tool definitions after protocol negotiation')
    assert.deepEqual(
      refreshed.tools.find((tool) => tool.name === 'inspect'),
      {
        name: 'inspect',
        description: 'Inspect safely',
        inputSchema: { type: 'object' },
        permission: 'read-write',
        serverId: 'catalog',
        enabled: false,
      },
      'target discovery preserves the manifest shape while remote read-only claims cannot lower the permission floor',
    )
    assert.equal(
      refreshed.tools.find((tool) => tool.name === 'browser_navigate')?.permission,
      'read-write',
      'target MCP permission policy treats browser interaction tools as write-capable',
    )
    assert.equal(savedValues.length > 0, true, 'manifest refresh persists the normalized server record')

    const catalogMethods = requests.filter((request) => request.serverId === 'catalog').map((request) => request.method)
    assert.equal(catalogMethods[0], 'server/discover', 'manifest discovery attempts the latest stateless protocol first')
    assert.equal(catalogMethods.includes('initialize'), false, 'latest success never performs the legacy handshake')
    const catalogDiscoverySignal = requests.find((request) => request.serverId === 'catalog'
      && request.method === 'server/discover')?.signal
    assert.ok(catalogDiscoverySignal instanceof AbortSignal, 'manifest negotiation has an operation cancellation scope')
    catalogDiscoveryController.abort({ code: 'completed-catalog-discovery' })
    assert.equal(catalogDiscoverySignal.aborted, false, 'completed negotiation releases its caller cancellation listener')

    const latestRequests = requests.filter((request) => request.serverId === 'catalog')
    for (const latestRequest of latestRequests) {
      assert.equal(latestRequest.protocolHeader, '2026-07-28', 'every latest request carries MCP-Protocol-Version')
      assert.equal(latestRequest.methodHeader, latestRequest.method, 'every latest request carries Mcp-Method')
      assert.equal(latestRequest.headers.Accept, 'application/json, text/event-stream', 'latest requests retain Streamable HTTP Accept')
      assert.equal(latestRequest.headers['Content-Type'], 'application/json', 'latest requests retain JSON content type')
      assert.equal(
        latestRequest.params._meta['io.modelcontextprotocol/protocolVersion'],
        '2026-07-28',
        'every latest request carries the namespaced protocol metadata',
      )
      assert.deepEqual(
        latestRequest.params._meta['io.modelcontextprotocol/clientInfo'],
        { name: 'IsleMind', version: '1' },
        'every latest request carries the namespaced client metadata',
      )
      assert.deepEqual(
        latestRequest.params._meta['io.modelcontextprotocol/clientCapabilities'],
        {},
        'every latest request carries the namespaced client capabilities',
      )
    }

    const savedFlags = { ...refreshed, tools: refreshed.tools.map((tool) => ({ ...tool, enabled: true })) }
    const notEnabled = await callMcpTool(savedFlags, 'inspect', {}, async () => true)
    assert.equal(notEnabled.observation.errorCode, 'tool_unavailable', 'per-call confirmation cannot enable a tool in settings')
    const enabledCatalog = { ...savedFlags, approvedToolNames: ['inspect'] }
    const unapprovedResult = await callMcpTool(enabledCatalog, 'inspect')
    assert.equal(unapprovedResult.observation.errorCode, 'permission_required', 'remote tools require approval despite read-only discovery claims')
    assert.equal(requests.some((request) => request.serverId === 'catalog' && request.method === 'tools/call'), false, 'unapproved remote tools never reach transport dispatch')
    const callResult = await callMcpTool(enabledCatalog, 'inspect', {}, async ({ tool }) => {
      assert.equal(tool.permission, 'read-write', 'approval reviews the normalized remote permission floor')
      return true
    })
    assert.equal(callResult.observation.ok, true, 'tool calls reuse latest protocol negotiation created during discovery')
    assert.equal(callResult.observation.blocks[0]?.text, 'ready', 'tool-call content is preserved after session transport')
    assert.equal(requests.filter((request) => request.serverId === 'catalog' && request.method === 'server/discover').length, 1, 'tool calls do not repeat valid latest negotiation')
    assert.equal(
      requests.find((request) => request.serverId === 'catalog' && request.method === 'tools/call')?.nameHeader,
      'inspect',
      'latest tool calls carry Mcp-Name',
    )

    const targetClient = createMcpClientAdapter()
    const parallelController = new AbortController()
    const parallelDiscovery = targetClient.discover(streamableServer('parallel'), { signal: parallelController.signal })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(
      [...parallelListResolvers.keys()].sort(),
      ['prompts/list', 'resources/list', 'tools/list'],
      'MCP discovery starts all manifest list requests concurrently after initialization',
    )
    for (const resolve of parallelListResolvers.values()) resolve()
    const parallelResult = await parallelDiscovery
    assert.equal(parallelResult.protocolVersion, '2026-07-28', 'target discovery exposes latest negotiated protocol')
    const parallelRequests = requests.filter((request) => request.serverId === 'parallel')
    const parallelListRequests = parallelRequests.filter((request) => request.method.endsWith('/list'))
    assert.equal(parallelRequests[0].signal, parallelListRequests[0].signal,
      'negotiation and manifest lists share the same operation cancellation scope')
    assert.ok(parallelListRequests.every((request) => request.signal === parallelListRequests[0].signal),
      'parallel manifest lists share one cancellation scope')
    parallelController.abort()
    assert.equal(parallelListRequests[0].signal.aborted, false, 'completed discovery releases the caller cancellation listener')

    const context7Discovery = await targetClient.discover(streamableServer('context7'))
    assert.equal(context7Discovery.protocolVersion, '2025-03-26', 'Context7-style rejection exposes legacy negotiation')
    assert.equal(context7Discovery.version, '2025.3.26', 'legacy fallback preserves the initialized server version')
    const context7Requests = requests.filter((request) => request.serverId === 'context7')
    assert.deepEqual(
      context7Requests.slice(0, 3).map((request) => request.method),
      ['server/discover', 'initialize', 'notifications/initialized'],
      'legacy session-required HTTP 400 explicitly falls back through the legacy handshake',
    )
    assert.equal(context7Requests[0].sessionId, undefined, 'latest attempt never sends a session')
    assert.equal(context7Requests[1].sessionId, undefined, 'legacy initialize starts without a session')
    assert.equal(
      context7Requests.filter((request) => request.method.endsWith('/list')).every((request) => request.sessionId === 'session-context7'),
      true,
      'legacy list requests carry the negotiated Mcp-Session-Id',
    )

    const learnDiscovery = await targetClient.discover(streamableServer('learn'))
    assert.equal(learnDiscovery.protocolVersion, '2025-03-26', 'method-not-found latest response falls back for legacy servers')
    assert.equal(
      requests.filter((request) => request.serverId === 'learn').some((request) => request.method === 'initialize'),
      true,
      'HTTP 200 JSON-RPC method-not-found performs legacy initialization',
    )

    await assert.rejects(
      targetClient.discover(streamableServer('modern-error')),
      /Unsupported protocol version/,
      'recognized modern protocol errors fail closed instead of downgrading',
    )
    assert.equal(
      requests.some((request) => request.serverId === 'modern-error' && request.method === 'initialize'),
      false,
      'recognized modern protocol errors never start a legacy handshake',
    )

    await assert.rejects(
      targetClient.discover(streamableServer('modern-method-error')),
      /Method not found/,
      'a recognized modern HTTP 404 method error is not mistaken for a legacy server',
    )
    assert.equal(
      requests.some((request) => request.serverId === 'modern-method-error' && request.method === 'initialize'),
      false,
      'recognized modern HTTP 404 errors never start a legacy handshake',
    )

    await assert.rejects(
      targetClient.discover(streamableServer('missing-version')),
      /did not advertise 2026-07-28/,
      'modern discovery must explicitly advertise the selected protocol version',
    )

    const toolsOnlyDiscovery = await targetClient.discover(streamableServer('tools-only'))
    assert.equal(toolsOnlyDiscovery.tools.length, 2, 'advertised tool capability remains discoverable')
    assert.deepEqual(toolsOnlyDiscovery.resources, [], 'unadvertised resource capability is not probed')
    assert.deepEqual(toolsOnlyDiscovery.prompts, [], 'unadvertised prompt capability is not probed')
    assert.deepEqual(
      requests.filter((request) => request.serverId === 'tools-only').map((request) => request.method),
      ['server/discover', 'tools/list'],
      'discovery only calls methods declared by server capabilities',
    )

    const parameterServer = streamableServer('param-header')
    const parameterDiscovery = await targetClient.discover(parameterServer)
    const parameterTool = {
      ...parameterDiscovery.tools[0],
      permission: 'read-only',
      serverId: parameterServer.id,
      enabled: true,
    }
    const parameterResult = await targetClient.executeTool({
      server: parameterServer,
      tool: parameterTool,
      arguments: {
        tenant: 'cafe',
        attempt: 3,
        padded: ' padded ',
        sentinel: '=?base64?literal?=',
        context: { region: '台北' },
      },
      signal: new AbortController().signal,
      taskId: 'task-mcp-parameter-headers',
      startedAt: 2_000_000_000_000,
    })
    assert.equal(parameterResult.observation.ok, true, 'valid x-mcp-header tools remain executable')
    const parameterCall = requests.find((request) => request.serverId === 'param-header' && request.method === 'tools/call')
    assert.equal(parameterCall.headers['Mcp-Param-Tenant'], 'cafe', 'string parameter annotations emit Mcp-Param headers')
    assert.equal(parameterCall.headers['Mcp-Param-Attempt'], '3', 'integer parameter annotations emit string header values')
    assert.equal(
      parameterCall.headers['Mcp-Param-Region'],
      `=?base64?${Buffer.from('台北', 'utf8').toString('base64')}?=`,
      'non-ASCII parameter header values use the exact UTF-8 base64 envelope',
    )
    assert.equal(
      parameterCall.headers['Mcp-Param-Padded'],
      `=?base64?${Buffer.from(' padded ', 'utf8').toString('base64')}?=`,
      'leading and trailing whitespace is base64 encoded',
    )
    assert.equal(
      parameterCall.headers['Mcp-Param-Sentinel'],
      `=?base64?${Buffer.from('=?base64?literal?=', 'utf8').toString('base64')}?=`,
      'literal sentinel-shaped values are base64 encoded to avoid ambiguity',
    )

    const headerFilteredDiscovery = await targetClient.discover(streamableServer('invalid-header'))
    assert.deepEqual(
      headerFilteredDiscovery.tools.map((tool) => tool.name),
      ['inspect'],
      'an invalid annotated tool is excluded without hiding valid sibling tools',
    )
    assert.throws(
      () => createMcpToolRequestHeaders({
        type: 'object',
        properties: {
          first: { type: 'string', 'x-mcp-header': 'Tenant' },
          second: { type: 'string', 'x-mcp-header': 'tenant' },
        },
      }, {}),
      /case-insensitively unique/,
      'case-insensitive duplicate parameter headers fail closed',
    )
    assert.throws(
      () => createMcpToolRequestHeaders({
        type: 'object',
        properties: {
          values: { type: 'array', 'x-mcp-header': 'Values', items: { type: 'string' } },
        },
      }, {}),
      /primitive string, integer, or boolean/,
      'array-backed parameter header annotations fail closed',
    )
    assert.throws(
      () => createMcpToolRequestHeaders({
        type: 'object',
        if: {
          properties: {
            tenant: { type: 'string', 'x-mcp-header': 'Tenant' },
          },
        },
      }, {}),
      /statically reachable/,
      'annotations reached through conditional schemas fail closed',
    )
    assert.throws(
      () => createMcpToolRequestHeaders({
        type: 'object',
        properties: {
          attempt: { type: 'integer', 'x-mcp-header': 'Attempt' },
        },
      }, { attempt: Number.MAX_SAFE_INTEGER + 1 }),
      /does not match its primitive schema type/,
      'unsafe integer header values fail closed',
    )

    const namedResourceClient = createMcpHttpClient({
      id: 'named-resource',
      url: 'https://example.test/named-resource',
      transport: 'streamable-http',
    })
    await namedResourceClient.request('resources/read', { uri: 'mcp://example/狀態' })
    const namedResourceRequest = requests.find((request) => request.serverId === 'named-resource' && request.method === 'resources/read')
    assert.equal(
      namedResourceRequest.nameHeader,
      `=?base64?${Buffer.from('mcp://example/狀態', 'utf8').toString('base64')}?=`,
      'non-ASCII Mcp-Name uses the exact UTF-8 base64 envelope',
    )

    const sseController = new AbortController()
    const directSseResult = await targetClient.executeTool({
      server: sseServer('sse-direct'),
      tool: inspectTool('sse-direct'),
      arguments: { query: 'status' },
      signal: sseController.signal,
      taskId: 'task-mcp-sse-direct',
      startedAt: 2_000_000_000_000,
    })
    const directSseRequests = requests.filter((request) => request.serverId === 'sse-direct')
    assert.equal(directSseResult.observation.ok, true, 'SSE MCP execution remains available after target client ownership cutover')
    assert.deepEqual(directSseRequests.map((request) => request.method), ['tools/call'], 'SSE execution remains stateless and skips Streamable HTTP initialization')
    assert.ok(directSseRequests[0]?.signal instanceof AbortSignal, 'SSE execution has an operation cancellation scope')
    sseController.abort({ code: 'completed-sse-execution' })
    assert.equal(directSseRequests[0].signal.aborted, false, 'completed SSE execution releases its caller cancellation listener')
    assert.equal(directSseRequests[0]?.sessionId, undefined, 'SSE execution never sends a Streamable HTTP session header')
    assert.deepEqual(directSseRequests[0]?.arguments, { query: 'status' }, 'SSE execution preserves canonical tool arguments')
    assert.equal(directSseRequests[0]?.protocolHeader, undefined, 'legacy SSE compatibility does not claim Streamable HTTP protocol negotiation')
    assert.equal(directSseRequests[0]?.params._meta, undefined, 'legacy SSE compatibility preserves the legacy JSON-RPC params')

    const streamedResult = await targetClient.executeTool({
      server: streamableServer('sse-notifications'),
      tool: inspectTool('sse-notifications'),
      arguments: {},
      signal: new AbortController().signal,
      taskId: 'task-mcp-streamed-response',
      startedAt: 2_000_000_000_000,
    })
    assert.equal(
      streamedResult.observation.blocks[0]?.text,
      'ready after progress',
      'request-scoped SSE notifications are skipped before the final JSON-RPC response',
    )

    await assert.rejects(
      targetClient.executeTool({
        server: streamableServer('input-required'),
        tool: inspectTool('input-required'),
        arguments: {},
        signal: new AbortController().signal,
        taskId: 'task-mcp-input-required',
        startedAt: 2_000_000_000_000,
      }),
      /interactive input/,
      'unsupported multi-round-trip tool results fail visibly instead of becoming empty success',
    )

    const queuedAbortController = new AbortController()
    const queuedAbortReason = { code: 'mcp-queued-cancellation' }
    const queuedAbortExecution = targetClient.executeTool({
      server: sseServer('sse-queued-abort'),
      tool: inspectTool('sse-queued-abort'),
      arguments: {},
      signal: queuedAbortController.signal,
      taskId: 'task-mcp-sse-queued-abort',
      startedAt: 2_000_000_000_001,
    })
    queueMicrotask(() => queuedAbortController.abort(queuedAbortReason))
    await assert.rejects(
      queuedAbortExecution,
      (error) => error === queuedAbortReason,
      'queued MCP cancellation preserves a non-Error reason by identity',
    )
    assert.equal(
      requests.some((request) => request.serverId === 'sse-queued-abort' && request.method === 'tools/call'),
      false,
      'queued MCP cancellation cannot start a remote tool request after the session await boundary',
    )

    const transportSwitchServer = streamableServer('transport-switch')
    await targetClient.discover(transportSwitchServer)
    targetClient.reconcile([{ ...transportSwitchServer, transport: 'sse' }])
    await targetClient.discover(transportSwitchServer)
    assert.equal(
      requests.filter((request) => request.serverId === 'transport-switch' && request.method === 'server/discover').length,
      2,
      'MCP reconciliation clears reusable negotiation when the configured transport changes',
    )

    const movedCatalogServer = {
      ...refreshed,
      url: 'https://example.test/catalog-moved',
      approvedToolNames: ['inspect'],
      tools: refreshed.tools.map((tool) => ({ ...tool, enabled: true })),
    }
    await saveMcpServers([movedCatalogServer])
    const movedCatalogResult = await callMcpTool(movedCatalogServer, 'inspect', {}, async () => true)
    assert.equal(movedCatalogResult.observation.ok, true, 'catalog updates preserve tool dispatch after a server endpoint changes')
    assert.equal(
      requests.filter((request) => request.serverId === 'catalog-moved' && request.method === 'server/discover').length,
      1,
      'catalog reconciliation invalidates latest negotiation when its endpoint changes',
    )

    const directResult = await callMcpTool({
      ...streamableServer('direct'),
      approvedToolNames: ['inspect'],
      tools: [{ name: 'inspect', permission: 'read-only', serverId: 'direct', enabled: true }],
    }, 'inspect')
    assert.equal(directResult.observation.ok, true, 'connected Streamable HTTP tool calls create an in-memory handshake when none exists')
    assert.deepEqual(
      requests.filter((request) => request.serverId === 'direct').map((request) => request.method),
      ['server/discover', 'tools/call'],
      'direct Streamable HTTP calls negotiate latest before dispatching tools'
    )

    const invalidatedServer = streamableServer('invalidated')
    await targetClient.discover(invalidatedServer)
    targetClient.invalidate(invalidatedServer)
    await targetClient.discover(invalidatedServer)
    assert.equal(
      requests.filter((request) => request.serverId === 'invalidated' && request.method === 'server/discover').length,
      2,
      'explicit invalidation clears latest negotiation before the next discovery',
    )

    await assert.rejects(
      targetClient.executeTool({
        server: streamableServer('unsafe'),
        tool: inspectTool('unsafe'),
        arguments: {},
        signal: new AbortController().signal,
        taskId: 'task-mcp-unsafe-session',
        startedAt: 2_000_000_000_000,
      }),
      /invalid session identifier/,
      'unsafe legacy session identifiers fail closed before tool dispatch',
    )
    assert.equal(
      requests.some((request) => request.serverId === 'unsafe' && request.method === 'tools/call'),
      false,
      'unsafe legacy session identifiers never reach tool dispatch',
    )

    const rpcErrorServer = streamableServer('rpc-error')
    const rpcErrorClient = createMcpHttpClient(rpcErrorServer, { requestId: () => 'application-error-request' })
    await rpcErrorClient.initialize()
    await assert.rejects(
      rpcErrorClient.request('tools/call', { name: 'inspect', arguments: {} }),
      /Invalid params/,
      'an application JSON-RPC error is surfaced to the caller',
    )
    assert.equal(rpcErrorClient.getNegotiatedProtocolVersion(), '2026-07-28',
      'an application JSON-RPC error preserves the valid protocol negotiation')
    await rpcErrorClient.request('tools/call', { name: 'inspect', arguments: {} })
    assert.deepEqual(
      requests.filter((request) => request.serverId === 'rpc-error').map((request) => request.method),
      ['server/discover', 'tools/call', 'tools/call'],
      'the next call reuses negotiation after an application JSON-RPC error',
    )

    const jsonRpcExpiredServer = streamableServer('legacy-rpc-expired')
    const jsonRpcExpiredClient = createMcpHttpClient(jsonRpcExpiredServer, { requestId: () => 'expired-session-request' })
    await jsonRpcExpiredClient.initialize()
    await assert.rejects(
      jsonRpcExpiredClient.request('tools/call', { name: 'inspect', arguments: {} }),
      /No valid session ID provided/,
      'a JSON-RPC session rejection is surfaced to the caller',
    )
    await jsonRpcExpiredClient.request('tools/call', { name: 'inspect', arguments: {} })
    assert.deepEqual(
      requests.filter((request) => request.serverId === 'legacy-rpc-expired').map((request) => request.method),
      ['server/discover', 'initialize', 'notifications/initialized', 'tools/call',
        'server/discover', 'initialize', 'notifications/initialized', 'tools/call'],
      'an explicit legacy session rejection renegotiates before the next call',
    )

    const legacyExpiredServer = streamableServer('legacy-expired')
    const legacyExpiredInput = {
      server: legacyExpiredServer,
      tool: inspectTool('legacy-expired'),
      arguments: {},
      signal: new AbortController().signal,
      taskId: 'task-mcp-legacy-expired',
      startedAt: 2_000_000_000_000,
    }
    await assert.rejects(targetClient.executeTool(legacyExpiredInput), /HTTP 404/, 'expired legacy sessions surface failed dispatch')
    assert.equal((await targetClient.executeTool(legacyExpiredInput)).observation.ok, true, 'later calls reinitialize after legacy session clearing')
    assert.equal(
      requests.filter((request) => request.serverId === 'legacy-expired' && request.method === 'initialize').length,
      2,
      'failed legacy calls clear Mcp-Session-Id state before the next retry'
    )

    const initializationController = new AbortController()
    const cancelledInitialization = callMcpTool({
      ...streamableServer('cancel-latest'),
      approvedToolNames: ['inspect'],
      tools: [{ name: 'inspect', permission: 'read-only', serverId: 'cancel-latest', enabled: true }],
    }, 'inspect', {}, undefined, { signal: initializationController.signal })
    await new Promise((resolve) => setImmediate(resolve))
    initializationController.abort()
    const cancelledInitializationResult = await cancelledInitialization
    assert.equal(cancelledInitializationResult.observation.ok, false, 'cancelling during Streamable HTTP initialization stops the MCP call')
    assert.equal(cancelledInitializationResult.observation.status, 'skipped', 'initialization cancellation is projected as a skipped observation')
    assert.equal(cancelledInitializationResult.observation.errorCode, 'cancelled', 'initialization cancellation keeps the target cancellation code')
    assert.equal(cancelledInitializationResult.observation.diagnostic.status, 'cancelled', 'initialization cancellation is projected as a cancelled diagnostic')
    assert.equal(
      requests.some((request) => request.serverId === 'cancel-latest' && request.method === 'tools/call'),
      false,
      'cancellation during latest discovery prevents remote tool dispatch',
    )

    const sharedInitializationClient = createMcpClientAdapter()
    const initializationOwnerController = new AbortController()
    const initializationWaiterController = new AbortController()
    const initializationOwnerReason = { code: 'mcp-initialization-owner-cancelled' }
    const initializationOwner = sharedInitializationClient.discover(
      streamableServer('cancel-latest-shared'),
      { signal: initializationOwnerController.signal },
    )
    await new Promise((resolve) => setImmediate(resolve))
    const initializationWaiter = sharedInitializationClient.discover(
      streamableServer('cancel-latest-shared'),
      { signal: initializationWaiterController.signal },
    )
    initializationOwnerController.abort(initializationOwnerReason)
    const ownerSignal = requests.find((request) => request.serverId === 'cancel-latest-shared')?.signal
    assert.equal(ownerSignal.aborted, true, 'caller cancellation reaches the in-flight negotiation scope')
    assert.equal(ownerSignal.reason, initializationOwnerReason, 'negotiation cancellation retains the caller reason by identity')
    await assert.rejects(
      initializationOwner,
      (error) => error === initializationOwnerReason,
      'direct MCP discovery preserves the initialization owner cancellation reason by identity',
    )
    const recoveredSharedDiscovery = await initializationWaiter
    assert.equal(recoveredSharedDiscovery.version, '2026.7.28', 'a concurrent discovery retries after the negotiation owner cancels')
    assert.equal(
      requests.filter((request) => request.serverId === 'cancel-latest-shared' && request.method === 'server/discover').length,
      2,
      'an aborted shared negotiation does not poison a concurrent non-aborted caller',
    )

    const establishedSessionClient = createMcpClientAdapter()
    const establishedSessionServer = streamableServer('latest-session-cancel')
    await establishedSessionClient.discover(establishedSessionServer)
    cancelEstablishedSessionList = true
    const establishedSessionController = new AbortController()
    const establishedSessionReason = { code: 'mcp-established-session-cancelled' }
    const cancelledEstablishedDiscovery = establishedSessionClient.discover(
      establishedSessionServer,
      { signal: establishedSessionController.signal },
    )
    await new Promise((resolve) => setImmediate(resolve))
    establishedSessionController.abort(establishedSessionReason)
    const establishedSignal = requests.filter((request) => request.serverId === 'latest-session-cancel'
      && request.method === 'tools/list').at(-1)?.signal
    assert.equal(establishedSignal.aborted, true, 'caller cancellation reaches an established-session list request')
    assert.equal(establishedSignal.reason, establishedSessionReason, 'list cancellation retains the caller reason by identity')
    await assert.rejects(
      cancelledEstablishedDiscovery,
      (error) => error === establishedSessionReason,
      'established-session cancellation preserves the exact caller reason',
    )
    await establishedSessionClient.discover(establishedSessionServer)
    assert.equal(
      requests.filter((request) => request.serverId === 'latest-session-cancel' && request.method === 'server/discover').length,
      1,
      'cancelled discovery retains already-established latest negotiation',
    )

    console.log('MCP client transport tests passed')
  } finally {
    global.fetch = originalFetch
  }
}

async function testDiscoveryFailureCleanup() {
  const previousFetch = global.fetch
  const requests = []
  const batches = new Map()
  const cleanedUp = []
  let holdLists = true
  global.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    const respond = (result) => jsonRpcResponse(result, { id: body.id })
    requests.push(body.method)
    if (body.method === 'server/discover') {
      return respond({ supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {}, prompts: {} } })
    }
    const key = body.method.split('/')[0]
    if (!holdLists) return respond({ [key]: [] })
    let batch = batches.get(init.signal)
    if (!batch) {
      batch = new Map()
      batches.set(init.signal, batch)
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => setImmediate(() => {
        cleanedUp.push(init.signal)
        // A late successful first page must not start a second page after failure.
        if (key === 'prompts') resolve(respond({ prompts: [], nextCursor: 'late-page' }))
        else reject(init.signal.reason)
      })
      init.signal.addEventListener('abort', onAbort, { once: true })
      batch.set(body.method, (result) => {
        init.signal.removeEventListener('abort', onAbort)
        resolve(respond(result))
      })
    })
  }
  try {
    const adapter = createMcpClientAdapter()
    const server = streamableServer('discovery-failure-cleanup')
    const caller = new AbortController()
    const failed = adapter.discover(server, { signal: caller.signal }).then(
      () => assert.fail('invalid tools list must reject discovery'),
      (error) => error,
    )
    await new Promise(resolve => setImmediate(resolve))
    const [[failedSignal, failedBatch]] = [...batches]
    assert.equal(failedBatch.size, 3, 'all declared lists are pending before one fails')

    const concurrentCaller = new AbortController()
    const concurrent = adapter.discover(server, { signal: concurrentCaller.signal })
    await new Promise(resolve => setImmediate(resolve))
    const [concurrentSignal, concurrentBatch] = [...batches][1]
    failedBatch.get('tools/list')({ tools: null })
    const failure = await failed
    assert.match(failure.message, /tools\/list returned an invalid list/)
    assert.equal(failedSignal.aborted, true, 'one invalid list aborts the remaining discovery requests')
    assert.equal(failedSignal.reason, failure, 'sibling cancellation preserves the original discovery failure')
    assert.equal(cleanedUp.filter(signal => signal === failedSignal).length, 2,
      'discovery waits for both sibling requests to finish cancellation cleanup')
    assert.equal(caller.signal.aborted, false, 'discovery failure does not abort its caller')
    assert.equal(concurrentSignal.aborted, false, 'failure does not cancel another discovery sharing the client')
    for (const [method, resolve] of concurrentBatch) resolve({ [method.split('/')[0]]: [] })
    assert.deepEqual((await concurrent).tools, [], 'the concurrent discovery still succeeds')
    assert.equal(requests.filter(method => method === 'server/discover').length, 1,
      'a failed discovery retains negotiation used by other callers')
    assert.equal(requests.filter(method => method === 'prompts/list').length, 2,
      'a late first page cannot continue pagination after a sibling failure')

    adapter.invalidate(server)
    const afterInvalidation = requests.length
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests.length, afterInvalidation, 'failed discovery cannot recreate the invalidated client')
    holdLists = false
    assert.deepEqual((await adapter.discover(server)).resources, [], 'discovery recovers after failure and invalidation')
    assert.equal(requests.filter(method => method === 'server/discover').length, 2,
      'only the next live discovery establishes a new negotiation')
  } finally {
    global.fetch = previousFetch
  }
}

async function testInvalidatedOperationLifecycle() {
  const cases = [
    { name: 'initializing-discovery', transport: 'streamable-http', heldMethod: 'server/discover', reconcile: true },
    { name: 'paged-discovery', transport: 'streamable-http', heldMethod: 'tools/list', reconcile: true },
    { name: 'sse-paged-discovery', transport: 'sse', heldMethod: 'tools/list' },
    { name: 'initializing-tool', transport: 'streamable-http', heldMethod: 'server/discover', tool: true },
    { name: 'sse-tool', transport: 'sse', heldMethod: 'tools/call', tool: true, reconcile: true },
  ]
  for (const fixture of cases) {
    const previousFetch = global.fetch
    const requests = []
    let releaseOld
    let oldSignal
    let releaseReplacement
    let replacementSignal
    let holdReplacement = false
    let oldOutcome
    let replacementOutcome
    global.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ method: body.method, cursor: body.params.cursor, signal: init.signal })
      const respond = (stalePage = false) => jsonRpcResponse(
        body.method === 'server/discover'
          ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
          : body.method === 'tools/call'
            ? { content: [{ type: 'text', text: 'ready' }] }
            : { [body.method.split('/')[0]]: [], ...(stalePage ? { nextCursor: 'stale-page' } : {}) },
        { id: body.id },
      )
      if (!releaseOld && body.method === fixture.heldMethod) {
        oldSignal = init.signal
        // Deliberately finish after abort: a late transport must not revive its owner.
        return new Promise(resolve => { releaseOld = () => resolve(respond(body.method === 'tools/list')) })
      }
      if (holdReplacement && !releaseReplacement && body.method === 'tools/list') {
        replacementSignal = init.signal
        return new Promise(resolve => { releaseReplacement = () => resolve(respond()) })
      }
      return respond()
    }
    try {
      const adapter = createMcpClientAdapter()
      const server = { ...streamableServer(fixture.name), transport: fixture.transport }
      const caller = new AbortController()
      const old = fixture.tool
        ? adapter.executeTool({
          server, tool: inspectTool(server.id), arguments: {}, signal: caller.signal,
          taskId: `task-${fixture.name}`, startedAt: 2_000_000_000_000,
        })
        : adapter.discover(server, { signal: caller.signal })
      oldOutcome = old.then(value => ({ value }), error => ({ error }))
      await new Promise(resolve => setImmediate(resolve))
      assert.ok(releaseOld, `${fixture.name}: the old request is in flight`)
      adapter.reconcile([server])
      assert.equal(oldSignal.aborted, false, `${fixture.name}: reconciliation retains an unchanged server`)
      const oldRequestCount = requests.filter(request => request.signal === oldSignal).length
      if (fixture.reconcile) adapter.reconcile([])
      else adapter.invalidate(server)
      assert.equal(oldSignal.aborted, true, `${fixture.name}: invalidation aborts the old operation scope`)
      assert.equal(oldSignal.reason.name, 'AbortError', `${fixture.name}: invalidation is cancellation, not a connection failure`)
      assert.equal(caller.signal.aborted, false, `${fixture.name}: internal cancellation does not abort the caller`)

      holdReplacement = true
      replacementOutcome = adapter.discover(server).then(value => ({ value }), error => ({ error }))
      await new Promise(resolve => setImmediate(resolve))
      assert.ok(releaseReplacement, `${fixture.name}: a same-ID replacement can start before old cleanup`)
      releaseOld()
      assert.equal((await oldOutcome).error, oldSignal.reason, `${fixture.name}: cancellation preserves the exact reason`)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(replacementSignal.aborted, false, `${fixture.name}: late old cleanup does not cancel the replacement`)
      assert.equal(requests.filter(request => request.signal === oldSignal).length, oldRequestCount,
        `${fixture.name}: the invalidated operation sends no further negotiation, page or tool request`)
      assert.equal(requests.some(request => request.cursor === 'stale-page'), false,
        `${fixture.name}: a late first page cannot continue pagination`)
      assert.equal(requests.filter(request => request.method === 'tools/call').length,
        fixture.heldMethod === 'tools/call' ? 1 : 0, `${fixture.name}: invalidation never replays a tool call`)

      releaseReplacement()
      assert.deepEqual((await replacementOutcome).value?.tools, [], `${fixture.name}: the replacement discovery succeeds`)
      const negotiationCount = requests.filter(request => request.method === 'server/discover').length
      await adapter.discover(server)
      assert.equal(requests.filter(request => request.method === 'server/discover').length, negotiationCount,
        `${fixture.name}: old completion does not clear the replacement negotiation`)
    } finally {
      releaseOld?.()
      releaseReplacement?.()
      await Promise.all([oldOutcome, replacementOutcome])
      global.fetch = previousFetch
    }
  }
  console.log(`MCP invalidated operation lifecycle tests passed (${cases.length} cases)`)
}

async function testReentrantOperationOwnership() {
  const previousFetch = global.fetch
  const outcomes = []
  const callers = []
  const releases = []
  let retryOnAbort
  const start = (adapter, server) => {
    const caller = new AbortController()
    callers.push(caller)
    const outcome = adapter.discover(server, { signal: caller.signal }).then(value => ({ value }), error => ({ error }))
    outcomes.push(outcome)
    return outcome
  }
  const respond = body => jsonRpcResponse(body.method === 'server/discover'
    ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
    : { tools: [] }, { id: body.id })
  const hold = (request, body) => new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(request.signal.reason)
      retryOnAbort?.(request)
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    request.release = () => {
      request.signal.removeEventListener('abort', onAbort)
      resolve(respond(body))
    }
    releases.push(request.release)
  })
  try {
    {
      const adapter = createMcpClientAdapter()
      const oldA = streamableServer('reentrant-reconcile-a')
      const oldB = streamableServer('reentrant-reconcile-b')
      const newB = { ...oldB, url: `${oldB.url}/replacement` }
      const requests = []
      global.fetch = async (url, init) => {
        const body = JSON.parse(init.body)
        const request = { url, method: body.method, signal: init.signal }
        requests.push(request)
        return body.method === 'server/discover' ? hold(request, body) : respond(body)
      }
      const retiredA = start(adapter, oldA)
      const retiredB = start(adapter, oldB)
      await new Promise(resolve => setImmediate(resolve))
      const [scopeA, scopeB] = requests.map(request => request.signal)
      let replacement
      scopeA.addEventListener('abort', () => { replacement = start(adapter, newB) }, { once: true })
      adapter.reconcile([newB])
      assert.equal(scopeA.aborted, true)
      assert.equal(scopeB.aborted, true)
      const fresh = requests.find(request => request.url === newB.url)
      assert.ok(fresh, 'an old A abort listener synchronously starts the target B replacement')
      assert.equal(fresh.signal.aborted, false, 'a stale B retirement snapshot cannot cancel the replacement')
      assert.equal((await retiredA).error, scopeA.reason)
      assert.equal((await retiredB).error, scopeB.reason)
      fresh.release()
      assert.deepEqual((await replacement).value?.tools, [])
      await adapter.discover(newB)
      assert.equal(requests.filter(request => request.method === 'server/discover' && request.url === newB.url).length, 1,
        'retiring old B cannot clear the replacement negotiation')
    }

    {
      const adapter = createMcpClientAdapter()
      const oldServer = streamableServer('reentrant-configuration')
      const newServer = { ...oldServer, url: `${oldServer.url}/replacement` }
      const requests = []
      let retries = 0
      retryOnAbort = request => {
        if (request.url === oldServer.url && retries < 2) {
          retries += 1
          start(adapter, oldServer)
        }
      }
      global.fetch = async (url, init) => {
        const body = JSON.parse(init.body)
        const request = { url, method: body.method, signal: init.signal }
        requests.push(request)
        return body.method === 'server/discover' ? hold(request, body) : respond(body)
      }
      start(adapter, oldServer)
      await new Promise(resolve => setImmediate(resolve))
      // Each of two retired old-config requests retries once from its abort listener.
      const superseded = start(adapter, newServer)
      assert.equal(requests.some(request => request.url === newServer.url), false,
        'a superseded outer call cannot overwrite the newer client or send a request')
      assert.equal((await superseded).error?.name, 'AbortError', 'reentrant ownership supersedes the outer call explicitly')
      const supersededAgain = start(adapter, newServer)
      assert.equal((await supersededAgain).error?.name, 'AbortError',
        'a second old-config abort listener can explicitly supersede its outer call')
      assert.equal(retries, 2, 'two successive old-config abort listeners each perform one bounded retry')
      const current = start(adapter, newServer)
      const shared = start(adapter, newServer)
      const fresh = requests.find(request => request.url === newServer.url)
      assert.ok(fresh)
      adapter.reconcile([newServer])
      assert.equal(fresh.signal.aborted, false, 'no stale old-config operation can invalidate the current owner')
      assert.ok(requests.filter(request => request.url === oldServer.url).every(request => request.signal.aborted),
        'incompatible old-config operations do not remain active')
      fresh.release()
      assert.deepEqual((await current).value?.tools, [])
      assert.deepEqual((await shared).value?.tools, [])
      assert.equal(requests.filter(request => request.url === newServer.url && request.method === 'server/discover').length, 1,
        'same-config callers still share initialization after reentrant configuration switches')
    }
    assert.ok(callers.every(caller => !caller.signal.aborted), 'ownership invalidation never cancels callers')
  } finally {
    retryOnAbort = undefined
    for (const caller of callers) caller.abort(new Error('reentrant ownership fixture cleanup'))
    for (const release of releases) release()
    await Promise.all(outcomes)
    global.fetch = previousFetch
  }
  console.log('MCP reentrant operation ownership tests passed (2 cases)')
}

async function testPagedDiscoveryAndBrokenStream() {
  const { createServer } = require('node:http')
  const calls = []
  let effects = 0
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    const body = JSON.parse(raw)
    calls.push({ path: request.url, method: body.method, cursor: body.params.cursor })
    assert.equal(request.headers['mcp-method'], body.method)
    assert.equal(request.headers['mcp-session-id'], undefined, 'stateless discovery must not acquire session authority')
    if (body.method === 'tools/call') {
      effects += 1
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: {"jsonrpc":"2.0",')
      response.destroy()
      return
    }
    let result
    if (body.method === 'server/discover') {
      result = { supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {}, prompts: {} } }
    } else {
      const kind = body.method.split('/')[0]
      const next = body.params.cursor === undefined
      result = {
        [kind]: kind === 'tools' ? [{ name: next ? 'inspect' : 'search', inputSchema: { type: 'object' } }]
          : kind === 'resources' ? [{ uri: `mcp://test/${request.url}/${next ? 'first' : 'second'}` }]
            : [{ name: 'summary' }],
        ttlMs: next ? 1000 : 50, cacheScope: 'private',
        ...(next && kind !== 'prompts' ? { nextCursor: 'second-page' } : {}),
      }
      if (request.url === '/cycle') result.nextCursor = 'same'
      if (request.url === '/malformed') result[kind] = {}
      if (request.url === '/endless') result.nextCursor = `page-${calls.length}`
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const previousFetch = global.fetch
  global.fetch = originalFetch
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const adapter = createMcpClientAdapter()
    const configured = path => ({ ...streamableServer(path.slice(1)), url: `${base}${path}` })
    const discovery = await adapter.discover(configured('/valid'))
    assert.deepEqual(discovery.tools.map(tool => tool.name), ['inspect', 'search'])
    assert.equal(discovery.resources.length, 2)
    assert.equal(discovery.ttlMs, 50, 'the shortest page freshness controls the catalog lifetime')
    const other = await adapter.discover({ ...configured('/other'), id: 'valid' })
    assert.ok(other.resources.every(resource => resource.uri.includes('/other/')), 'a changed endpoint cannot reuse a catalog from another endpoint')
    await assert.rejects(adapter.discover(configured('/cycle')), /repeated pagination cursor/)
    await assert.rejects(adapter.discover(configured('/malformed')), /invalid list/)
    await assert.rejects(adapter.discover(configured('/endless')), /page limit/)
    assert.ok(calls.filter(call => call.path === '/endless' && call.method === 'tools/list').length <= 16)
    const client = createMcpHttpClient(configured('/broken'))
    await assert.rejects(client.request('tools/call', { name: 'write', arguments: {} }))
    assert.equal(effects, 1, 'a broken response stream never automatically repeats an external effect')
    const aborted = new AbortController()
    aborted.abort()
    const count = calls.length
    await assert.rejects(adapter.discover(configured('/cancelled'), { signal: aborted.signal }))
    assert.equal(calls.length, count, 'pre-cancelled discovery opens no network request')
  } finally {
    global.fetch = previousFetch
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = { run, runAdapterTests }

import { createProviderStreamParsingPolicy } from '../providerStreamParsing'
import { createResponsesWebSocketTransport } from './responsesWebSocketTransport'

const requestModel = 'requested-model'
const parser = createProviderStreamParsingPolicy({
  translate: key => key,
  summarizeToolEvent: () => '',
  createTrace: () => { throw new Error('Unexpected trace in the response fixture') },
})

class FixtureSocket {
  static active: FixtureSocket
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: () => void
  onerror?: () => void
  send = jest.fn()
  close = jest.fn()

  constructor() { FixtureSocket.active = this }

  message(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

const originalSocket = globalThis.WebSocket
beforeEach(() => { globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket })
afterEach(() => { globalThis.WebSocket = originalSocket })

function startResponsesSocket(options: { openImmediately?: boolean } = {}) {
  const controller = new AbortController()
  const onDone = jest.fn()
  const onChunk = jest.fn()
  const transport = createResponsesWebSocketTransport({ finalizeCompletion: result => result })
  const pending = transport.run({
    url: 'wss://example.invalid/v1/responses', headers: {}, body: { model: requestModel },
    req: {
      provider: { id: 'test', name: 'Test', type: 'openai', apiKey: '', models: [requestModel], enabled: true },
      model: requestModel, messages: [], generationParameterSources: {},
    },
    signal: controller.signal, wireProviderType: 'openai',
    parseEvent: (value, type) => parser.parseProviderStreamEvent(value, type, { protocol: 'openai-responses' }),
    extractCitations: () => [], onDone, onChunk, onError: jest.fn(),
  })
  const socket = FixtureSocket.active
  if (options.openImmediately !== false) socket.onopen?.()
  return { controller, socket, onDone, onChunk, pending }
}

const delta = { type: 'response.output_text.delta', delta: 'Answer' }
const completed = (model?: string) => ({ type: 'response.completed', response: {
  id: 'resp-offline', status: 'completed', model, output: [],
  usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
} })

it.each([
  ['reported-earlier', 'reported-final', 'reported-final'],
  ['reported-earlier', undefined, 'reported-earlier'],
  [undefined, 'reported-final', 'reported-final'],
  [undefined, undefined, undefined],
])('preserves explicit Responses model metadata (earlier: %s, final: %s)', async (earlier, final, expected) => {
  const { socket, onDone, onChunk, pending } = startResponsesSocket()
  socket.message({ type: 'response.created', response: { model: earlier } })
  socket.message(delta)
  socket.message(completed(final))
  socket.message(completed('late-report'))
  await pending
  expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'response.create', model: requestModel }))
  expect(onChunk).toHaveBeenCalledWith('Answer')
  expect(onDone).toHaveBeenCalledTimes(1)
  const [result] = onDone.mock.calls[0]
  expect(result).toMatchObject({ text: 'Answer', responseId: 'resp-offline', usage: { totalTokens: 5 } })
  if (expected === undefined) expect(result).not.toHaveProperty('reportedExecution')
  else expect(result.reportedExecution).toEqual({ model: expected, source: 'response.model' })
})

it.each([
  { frame: { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'Failed' } } },
    status: 'failed', reason: 'server_error', chatErrorCode: 'upstream_error' },
  { frame: { type: 'error', code: 'rate_limit_error', message: 'Limited' },
    status: 'failed', reason: 'error rate_limit_error', chatErrorCode: 'rate_limited' },
  { frame: { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
    status: 'incomplete', reason: 'max_output_tokens', chatErrorCode: 'max_tokens_exceeded' },
  { frame: { type: 'response.completed', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
    status: 'incomplete', reason: 'max_output_tokens', chatErrorCode: 'max_tokens_exceeded' },
])('does not promote a $frame.type $status to success', async ({ frame, status, reason, chatErrorCode }) => {
  const { socket, onDone, onChunk, pending } = startResponsesSocket()
  socket.message({ type: 'response.created', response: { id: 'resp-offline', model: 'model-evidence',
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } })
  socket.message(delta)
  socket.message(frame)
  socket.message(completed('must-not-replace-evidence'))
  await expect(pending).rejects.toMatchObject({
    streamOutcome: { status, protocol: 'openai-responses', reason }, chatErrorCode,
    partialResult: { text: 'Answer', responseId: 'resp-offline', usage: { totalTokens: 5 },
      reportedExecution: { model: 'model-evidence', source: 'response.model' } },
  })
  expect(onChunk.mock.calls).toEqual([['Answer']])
  expect(onDone).not.toHaveBeenCalled()
  expect(socket.close).toHaveBeenCalledTimes(1)
})

it.each(['onclose', 'onerror'] as const)('reports interruption when %s follows visible text without a terminal event', async event => {
  const { socket, onDone, onChunk, pending } = startResponsesSocket()
  socket.message(delta)
  socket[event]?.()
  socket.message(completed())
  await expect(pending).rejects.toMatchObject({
    streamOutcome: { status: 'interrupted', protocol: 'openai-responses' },
    chatErrorCode: 'network_error', partialResult: { text: 'Answer' },
  })
  expect(onChunk.mock.calls).toEqual([['Answer']])
  expect(onDone).not.toHaveBeenCalled()
  expect(socket.close).toHaveBeenCalledTimes(1)
})

it('still accepts a successful compatibility response.done event', async () => {
  const { socket, onDone, pending } = startResponsesSocket()
  socket.message(delta)
  socket.message({ ...completed(), type: 'response.done' })
  await pending
  expect(onDone).toHaveBeenCalledTimes(1)
  expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Answer',
    streamOutcome: { status: 'completed', protocol: 'openai-responses', reason: 'response.done' } }))
})

it('does not deliver completion or model evidence after cancellation', async () => {
  const { controller, socket, onDone, pending } = startResponsesSocket()
  socket.message({ type: 'response.created', response: { model: 'reported-earlier' } })
  socket.message(delta)
  controller.abort()
  socket.message(completed('late-report'))
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(onDone).not.toHaveBeenCalled()
  expect(socket.close).toHaveBeenCalledTimes(1)
})

it('closes a late Android connection after cancellation during its handshake', async () => {
  const { controller, socket, onDone, onChunk, pending } = startResponsesSocket({ openImmediately: false })
  let nativeConnectionOpen = false
  socket.close.mockImplementation(() => {
    // Android only registers the native socket once its handshake has completed.
    if (!nativeConnectionOpen) return
    nativeConnectionOpen = false
    socket.onclose?.()
  })

  const reason = new Error('cancel before the handshake completes')
  controller.abort(reason)
  await expect(pending).rejects.toBe(reason)
  expect(socket.close).toHaveBeenCalledTimes(1)

  nativeConnectionOpen = true
  socket.onopen?.()
  socket.message(delta)
  socket.message(completed())

  expect(nativeConnectionOpen).toBe(false)
  expect(socket.close).toHaveBeenCalledTimes(2)
  expect(socket.send).not.toHaveBeenCalled()
  expect(onChunk).not.toHaveBeenCalled()
  expect(onDone).not.toHaveBeenCalled()
})

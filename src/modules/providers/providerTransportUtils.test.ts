import { fetchProviderWithTimeout, MAX_PROVIDER_RESPONSE_CHARACTERS, safeProviderResponseJson, safeProviderResponseText } from './providerTransportUtils'

test('cancels an unread response returned after its request deadline', async () => {
  jest.useFakeTimers()
  try {
    let deliver!: (response: Response) => void
    const fetcher = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockImplementation(() => new Promise<Response>(resolve => { deliver = resolve }))
    const pending = fetchProviderWithTimeout(fetcher, 'https://provider.invalid/models', undefined, 1_000)
    const timedOut = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
    const signal = fetcher.mock.calls[0][1]?.signal
    await jest.advanceTimersByTimeAsync(1_000)
    expect(signal?.aborted).toBe(true)
    await timedOut

    const cancel = jest.fn(() => Promise.resolve())
    deliver({ body: { cancel } } as unknown as Response)
    await Promise.resolve()
    expect(cancel).toHaveBeenCalledTimes(1)
  } finally { jest.useRealTimers() }
})

test('rejects a buffered huge JSON before parsing instead of treating it as empty content', async () => {
  await expect(safeProviderResponseText({ text: async () => 'x'.repeat(MAX_PROVIDER_RESPONSE_CHARACTERS + 1) })).rejects.toThrow('parsing limit')
})
test('refuses an oversized declared body without reading it', async () => {
  const text = jest.fn(async () => 'unused')
  await expect(safeProviderResponseText({ text, headers: { get: () => String(MAX_PROVIDER_RESPONSE_CHARACTERS * 4 + 1) } as unknown as Headers })).rejects.toThrow('parsing limit')
  expect(text).not.toHaveBeenCalled()
})
test('reports oversized text and releases the reader without waiting for transport cleanup', async () => {
  const cleanup = Promise.withResolvers<void>()
  const cancel = jest.fn(() => cleanup.promise)
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) { controller.enqueue(new Uint8Array(MAX_PROVIDER_RESPONSE_CHARACTERS + 1)) },
    cancel,
  })
  const text = jest.fn()
  const result = safeProviderResponseText({ body, text })
  try {
    const nextTurn = new Promise<void>(resolve => setImmediate(resolve))
    await expect(Promise.race([result, nextTurn])).rejects.toMatchObject({ name: 'ProviderResponseLimitError' })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
    expect(text).not.toHaveBeenCalled()
  } finally { cleanup.resolve() }
})

test('cancelling a partially read stream rejects with the original reason instead of returning partial text', async () => {
  const controller = new AbortController()
  const reason = new Error('Read stopped')
  const reading = Promise.withResolvers<void>()
  const cleanup = Promise.withResolvers<void>()
  const cancel = jest.fn(() => cleanup.promise)
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(stream) { stream.enqueue(new TextEncoder().encode('partial')) },
    pull() { reading.resolve() },
    cancel,
  }, { highWaterMark: 0 })
  const result = safeProviderResponseText({ body, text: jest.fn() }, controller.signal)
  try {
    await reading.promise
    controller.abort(reason)
    await expect(Promise.race([result, new Promise<void>(resolve => setImmediate(resolve))])).rejects.toBe(reason)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
  } finally { cleanup.resolve() }
})

test('bounded JSON reads preserve transport failures instead of masking them as parse errors', async () => {
  const failure = new Error('Synthetic response read failed')
  await expect(safeProviderResponseJson({ text: async () => { throw failure } })).rejects.toBe(failure)
})

test('bounded streamed text releases its cursor on success and overflow', async () => {
  for (const overflow of [false, true]) {
    const reader = { read: jest.fn().mockResolvedValueOnce({ done: false, value: new TextEncoder().encode(overflow ? 'x'.repeat(MAX_PROVIDER_RESPONSE_CHARACTERS + 1) : 'hello') }).mockResolvedValue({ done: true }),
      cancel: jest.fn(async () => {}), releaseLock: jest.fn() }
    const response = { text: jest.fn(), body: { getReader: () => reader } } as unknown as Response
    if (overflow) { await expect(safeProviderResponseText(response)).rejects.toThrow('parsing limit'); expect(reader.cancel).toHaveBeenCalledTimes(1) }
    else expect(await safeProviderResponseText(response)).toBe('hello')
    expect(reader.releaseLock).toHaveBeenCalledTimes(1)
    expect(response.text).not.toHaveBeenCalled()
  }
})

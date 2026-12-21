import { readContentUriUtf8 } from './contentUriReader'

const uri = 'content://local-import/document/notes.txt'

afterEach(() => { jest.restoreAllMocks() })

it.each([
  [new Uint8Array([0xe4, 0xb8, 0xad, 0xf0, 0x9f, 0x99, 0x82]), '中🙂'],
  [new Uint8Array(), ''],
  [new Uint8Array([0xff, 0x61]), '\ufffda'],
] as const)('decodes UTF-8 bytes without requiring a cancellation signal: %j', async (bytes, expected) => {
  const response = Object.assign(new Response(), { arrayBuffer: async () => bytes.buffer })
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)

  await expect(readContentUriUtf8(uri)).resolves.toBe(expected)
})

it('does not fetch an already cancelled content URI', async () => {
  const controller = new AbortController()
  controller.abort()
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response())

  await expect(readContentUriUtf8(uri, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).not.toHaveBeenCalled()
})

it('aborts the waiting fetch transport without starting the response body', async () => {
  const controller = new AbortController()
  const arrayBuffer = jest.fn(async () => new ArrayBuffer(0))
  const response = Object.assign(new Response(), { arrayBuffer })
  let releaseResponse!: () => void
  let removeAbortListener = () => {}
  let transportAborted = false
  jest.spyOn(globalThis, 'fetch').mockImplementationOnce((_input, options) => new Promise<Response>((resolve, reject) => {
    const abortTransport = () => {
      transportAborted = true
      removeAbortListener()
      reject(new DOMException('The content URI request was aborted.', 'AbortError'))
    }
    removeAbortListener = () => options?.signal?.removeEventListener('abort', abortTransport)
    releaseResponse = () => { removeAbortListener(); resolve(response) }
    if (options?.signal?.aborted) abortTransport()
    else options?.signal?.addEventListener('abort', abortTransport, { once: true })
  }))
  const pending = readContentUriUtf8(uri, controller.signal)
  const outcome = pending.then(value => value, error => error)
  try {
    controller.abort()
    expect(transportAborted).toBe(true)
    await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
    expect(arrayBuffer).not.toHaveBeenCalled()
  } finally { releaseResponse(); await outcome }
})

it('does not read a body from a response received after cancellation', async () => {
  const controller = new AbortController()
  let finishFetch!: (response: Response) => void
  jest.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise(resolve => { finishFetch = resolve }))
  const arrayBuffer = jest.fn(async () => new ArrayBuffer(0))
  const cancel = jest.fn(() => Promise.resolve())
  const response = Object.assign(new Response(), { arrayBuffer })
  Object.defineProperty(response, 'body', { value: { cancel } })
  const pending = readContentUriUtf8(uri, controller.signal)
  const outcome = pending.then(value => value, error => error)
  controller.abort()
  finishFetch(response)

  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
  expect(arrayBuffer).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('awaits an admitted body read but does not decode its late bytes after cancellation', async () => {
  const controller = new AbortController()
  let finishBody!: (bytes: ArrayBuffer) => void
  let enterBody!: () => void
  const bodyStarted = new Promise<void>(resolve => { enterBody = resolve })
  const arrayBuffer = jest.fn(() => new Promise<ArrayBuffer>(resolve => { finishBody = resolve; enterBody() }))
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Object.assign(new Response(), { arrayBuffer }))
  const decode = jest.spyOn(TextDecoder.prototype, 'decode')
  let settled = false
  const pending = readContentUriUtf8(uri, controller.signal).finally(() => { settled = true })
  const outcome = pending.then(value => value, error => error)
  expect(await Promise.race([bodyStarted.then(() => true), outcome.then(() => false)])).toBe(true)
  controller.abort()
  await Promise.resolve()
  expect(settled).toBe(false)
  finishBody(new Uint8Array([0xe4, 0xb8, 0xad]).buffer)

  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
  expect(decode).not.toHaveBeenCalled()
})

it('preserves the import read error for an unsuccessful response', async () => {
  const arrayBuffer = jest.fn(async () => new ArrayBuffer(0))
  const cancel = jest.fn(() => Promise.resolve())
  const response = Object.assign(new Response(null, { status: 404 }), { arrayBuffer })
  Object.defineProperty(response, 'body', { value: { cancel } })
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)

  await expect(readContentUriUtf8(uri)).rejects.toThrow('error.importReadFailed')
  expect(arrayBuffer).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
})

import { createAgentDefinitionFileTransfer } from './agentDefinitionFileTransfer.web'

const port = createAgentDefinitionFileTransfer({
  maxImportBytes: 64, exportDialogTitle: () => 'Export', now: () => new Date('2026-10-08T00:00:00Z'),
})

const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
const createUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
const revokeUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
const createElement = jest.fn()
const appendChild = jest.fn()
const createObjectURL = jest.fn(() => 'blob:agent-export')
const revokeObjectURL = jest.fn()

function pickerInput() {
  return Object.assign(new EventTarget(), {
    style: {}, files: [] as Pick<File, 'size' | 'text'>[], click: jest.fn(), remove: jest.fn(),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  createElement.mockReset()
  appendChild.mockReset()
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement, body: { appendChild } } })
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
})

afterEach(() => {
  jest.useRealTimers()
  for (const [target, key, descriptor] of [
    [globalThis, 'document', documentDescriptor],
    [URL, 'createObjectURL', createUrlDescriptor],
    [URL, 'revokeObjectURL', revokeUrlDescriptor],
  ] as const) {
    if (descriptor) Object.defineProperty(target, key, descriptor)
    else Reflect.deleteProperty(target, key)
  }
})

it('downloads the local JSON with the Agent filename and releases the owned URL after dispatch', async () => {
  const link = { href: '', download: '', click: jest.fn(), remove: jest.fn() }
  createElement.mockReturnValue(link)
  jest.useFakeTimers()

  await expect(port.exportJsonFile('{"name":"Research"}')).resolves.toEqual({ uri: 'blob:agent-export' })
  expect(link.download).toBe('islemind-agent-2026-10-08T00-00-00-000Z.json')
  expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/json' }))
  expect(link.click).toHaveBeenCalledTimes(1)
  expect(link.remove).toHaveBeenCalledTimes(1)
  expect(revokeObjectURL).not.toHaveBeenCalled()
  jest.advanceTimersByTime(30_000)
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:agent-export')
})

it.each(['element', 'append', 'click', 'remove'] as const)('releases the owned download URL when %s fails', async stage => {
  const failure = new Error(`download-${stage}`)
  const link = { href: '', download: '', click: jest.fn(), remove: jest.fn() }
  createElement.mockReturnValue(link)
  if (stage === 'element') createElement.mockImplementationOnce(() => { throw failure })
  if (stage === 'append') appendChild.mockImplementationOnce(() => { throw failure })
  if (stage === 'click') link.click.mockImplementationOnce(() => { throw failure })
  if (stage === 'remove') link.remove.mockImplementationOnce(() => { throw failure })
  jest.useFakeTimers()

  await expect(port.exportJsonFile('{}')).rejects.toBe(failure)
  jest.advanceTimersByTime(30_000)
  expect(revokeObjectURL).toHaveBeenCalledTimes(1)
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:agent-export')
})

it('does not create a download for an already-cancelled export', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(port.exportJsonFile('{}', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(createObjectURL).not.toHaveBeenCalled()
  expect(createElement).not.toHaveBeenCalled()
})

it('opens the local JSON picker synchronously and reads the selected file', async () => {
  const input = pickerInput()
  const file = { size: 2, text: jest.fn(async () => '{}') }
  createElement.mockReturnValue(input)
  const selection = port.selectJsonFile()
  expect(input.click).toHaveBeenCalledTimes(1)
  expect(input).toMatchObject({ type: 'file', accept: '.json,application/json' })
  input.files = [file]
  input.dispatchEvent(new Event('change'))
  await expect(selection).resolves.toEqual({ ok: true, json: '{}' })
  expect(file.text).toHaveBeenCalledTimes(1)
  expect(input.remove).toHaveBeenCalledTimes(1)
})

it('cancels a retired picker without reading late files and permits a fresh selection', async () => {
  const oldInput = pickerInput()
  const controller = new AbortController()
  createElement.mockReturnValue(oldInput)
  const selection = port.selectJsonFile({ signal: controller.signal })
  controller.abort()
  await expect(selection).resolves.toEqual({ ok: false, reason: 'operation_cancelled' })
  const input = pickerInput()
  createElement.mockReturnValue(input)
  const retry = port.selectJsonFile()
  const lateFile = { size: 2, text: jest.fn(async () => '{}') }
  oldInput.files = [lateFile]
  oldInput.dispatchEvent(new Event('change'))
  oldInput.dispatchEvent(new Event('cancel'))
  expect(lateFile.text).not.toHaveBeenCalled()
  expect(oldInput.remove).toHaveBeenCalledTimes(1)
  input.files = [{ size: 2, text: async () => '[]' }]
  input.dispatchEvent(new Event('change'))
  await expect(retry).resolves.toEqual({ ok: true, json: '[]' })
})

it('does not wait for a stalled read or encode its later result after cancellation', async () => {
  const input = pickerInput()
  let finishRead!: (json: string) => void
  const file = { size: 2, text: jest.fn(() => new Promise<string>(resolve => { finishRead = resolve })) }
  createElement.mockReturnValue(input)
  const controller = new AbortController()
  const selection = port.selectJsonFile({ signal: controller.signal })
  input.files = [file]
  input.dispatchEvent(new Event('change'))
  await Promise.resolve()
  expect(file.text).toHaveBeenCalledTimes(1)
  const encode = jest.spyOn(TextEncoder.prototype, 'encode')
  try {
    controller.abort()
    await expect(selection).resolves.toEqual({ ok: false, reason: 'operation_cancelled' })
    finishRead('中'.repeat(22))
    await Promise.resolve()
    expect(encode).not.toHaveBeenCalled()
    expect(input.remove).toHaveBeenCalledTimes(1)
  } finally {
    encode.mockRestore()
  }
})

it.each(['cancel', 'change'])('returns selection_cancelled when the browser dismisses with %s', async event => {
  const input = pickerInput()
  createElement.mockReturnValue(input)
  const selection = port.selectJsonFile()
  input.dispatchEvent(new Event(event))
  await expect(selection).resolves.toEqual({ ok: false, reason: 'selection_cancelled' })
  expect(input.remove).toHaveBeenCalledTimes(1)
})

it('releases the input and reports picker_failed if DOM insertion fails', async () => {
  const input = pickerInput()
  createElement.mockReturnValue(input)
  appendChild.mockImplementationOnce(() => { throw new Error('No document body') })
  await expect(port.selectJsonFile()).resolves.toEqual({ ok: false, reason: 'picker_failed' })
  expect(input.click).not.toHaveBeenCalled()
  expect(input.remove).toHaveBeenCalledTimes(1)
})

it.each([
  { size: 65, json: '{}', reads: 0 },
  { size: 1, json: '中'.repeat(22), reads: 1 },
])('checks both metadata and actual UTF-8 bytes before accepting a file of reported size $size', async ({ size, json, reads }) => {
  const input = pickerInput()
  const file = { size, text: jest.fn(async () => json) }
  createElement.mockReturnValue(input)
  const selection = port.selectJsonFile()
  input.files = [file]
  input.dispatchEvent(new Event('change'))
  await expect(selection).resolves.toEqual({ ok: false, reason: 'file_too_large' })
  expect(file.text).toHaveBeenCalledTimes(reads)
})

it('reports read_failed for a failed local file read', async () => {
  const input = pickerInput()
  createElement.mockReturnValue(input)
  const selection = port.selectJsonFile()
  input.files = [{ size: 2, text: async () => { throw new Error('File unavailable') } }]
  input.dispatchEvent(new Event('change'))
  await expect(selection).resolves.toEqual({ ok: false, reason: 'read_failed' })
  expect(input.remove).toHaveBeenCalledTimes(1)
})

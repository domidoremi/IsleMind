import { pickBrowserFile } from './browserFilePicker'

function fakeInput() {
  return Object.assign(new EventTarget(), {
    files: [] as File[], showPicker: jest.fn(), click: jest.fn(), remove: jest.fn(),
  })
}

const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
const createElement = jest.fn()
const appendChild = jest.fn()
let input: ReturnType<typeof fakeInput>

beforeEach(() => {
  input = fakeInput()
  createElement.mockReset().mockReturnValue(input)
  appendChild.mockReset()
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement, body: { appendChild } } })
})

afterEach(() => {
  if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
  else Reflect.deleteProperty(globalThis, 'document')
})

it('opens synchronously with the supplied filter and returns the selected File without reading it', async () => {
  const controller = new AbortController()
  const file = new File(['notes'], 'notes.md')
  const text = jest.spyOn(file, 'text')
  const result = pickBrowserFile(['.md', 'text/plain'], controller.signal)

  expect(appendChild).toHaveBeenCalledWith(expect.objectContaining({ type: 'file', accept: '.md,text/plain', hidden: true }))
  expect(input.showPicker).toHaveBeenCalledTimes(1)
  expect(input.click).not.toHaveBeenCalled()
  input.files = [file]
  input.dispatchEvent(new Event('change'))
  controller.abort()
  await expect(result).resolves.toBe(file)
  expect(text).not.toHaveBeenCalled()
  expect(input.remove).toHaveBeenCalledTimes(1)
})

it.each(['cancel', 'change'])('uses click if showPicker is missing and treats empty %s as dismissal', async event => {
  Reflect.deleteProperty(input, 'showPicker')
  const result = pickBrowserFile([], new AbortController().signal)

  expect(input.click).toHaveBeenCalledTimes(1)
  input.dispatchEvent(new Event(event))
  await expect(result).resolves.toBeUndefined()
  expect(input.remove).toHaveBeenCalledTimes(1)
})

it('does not create or open a picker when already aborted', async () => {
  await expect(pickBrowserFile([], AbortSignal.abort())).resolves.toBeUndefined()
  expect(createElement).not.toHaveBeenCalled()
})

it('releases a silent picker on abort, removes all listeners once, and ignores late events during a retry', async () => {
  const controller = new AbortController()
  const retired = input
  const added = jest.spyOn(retired, 'addEventListener')
  const removed = jest.spyOn(retired, 'removeEventListener')
  const signalAdded = jest.spyOn(controller.signal, 'addEventListener')
  const signalRemoved = jest.spyOn(controller.signal, 'removeEventListener')
  const cancelled = pickBrowserFile([], controller.signal)
  controller.abort()
  await expect(cancelled).resolves.toBeUndefined()
  expect(retired.remove).toHaveBeenCalledTimes(1)
  expect(removed.mock.calls).toEqual(added.mock.calls)
  expect(signalRemoved.mock.calls).toEqual(signalAdded.mock.calls)

  input = fakeInput()
  createElement.mockReturnValue(input)
  const retry = pickBrowserFile([], new AbortController().signal)
  retired.files = [new File(['stale'], 'old.md')]
  retired.dispatchEvent(new Event('change'))
  retired.dispatchEvent(new Event('cancel'))
  expect(retired.remove).toHaveBeenCalledTimes(1)
  const selected = new File(['new'], 'new.md')
  input.files = [selected]
  input.dispatchEvent(new Event('change'))
  await expect(retry).resolves.toBe(selected)
})

it('rejects the original picker activation error and releases the input for a retry', async () => {
  const denial = new DOMException('Picker blocked', 'NotAllowedError')
  const removed = jest.spyOn(input, 'removeEventListener')
  input.showPicker.mockImplementationOnce(() => { throw denial })

  await expect(pickBrowserFile([], new AbortController().signal)).rejects.toBe(denial)
  expect(input.click).not.toHaveBeenCalled()
  expect(removed.mock.calls.map(([event]) => event)).toEqual(['cancel', 'change'])
  expect(input.remove).toHaveBeenCalledTimes(1)

  input = fakeInput()
  createElement.mockReturnValue(input)
  const retry = pickBrowserFile([], new AbortController().signal)
  input.dispatchEvent(new Event('cancel'))
  await expect(retry).resolves.toBeUndefined()
})

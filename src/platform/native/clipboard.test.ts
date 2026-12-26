import * as Clipboard from 'expo-clipboard'
import { Platform } from 'react-native'
import { isWebClipboardWritePending, subscribeWebClipboardWrites, writeClipboardText } from './clipboard'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

beforeEach(() => {
  jest.mocked(Clipboard.setStringAsync).mockReset()
  jest.replaceProperty(Platform, 'OS', 'web')
})
afterEach(() => jest.restoreAllMocks())

it('starts inside the browser activation and blocks overlapping writes without replaying them', async () => {
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  const snapshots: boolean[] = []
  const unsubscribe = subscribeWebClipboardWrites(() => snapshots.push(isWebClipboardWritePending()))
  const first = writeClipboardText('First source')
  try {
    expect(write).toHaveBeenCalledWith('First source')
    expect(isWebClipboardWritePending()).toBe(true)
    await expect(writeClipboardText('Second source')).resolves.toBe(false)
    expect(write).toHaveBeenCalledTimes(1)
  } finally {
    pending.resolve(true)
    await first
    unsubscribe()
  }
  expect(snapshots).toEqual([true, false])
  expect(write).toHaveBeenCalledTimes(1)
  await expect(writeClipboardText('Second source')).resolves.toBe(true)
  expect(write.mock.calls).toEqual([['First source'], ['Second source']])
  expect(snapshots).toEqual([true, false])
})

it('holds the write after the initiating owner unsubscribes', async () => {
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise)
  const original = jest.fn()
  const unsubscribe = subscribeWebClipboardWrites(original)
  const first = writeClipboardText('Before navigation')
  unsubscribe()
  const replacement = jest.fn()
  const unsubscribeReplacement = subscribeWebClipboardWrites(replacement)
  try {
    expect(isWebClipboardWritePending()).toBe(true)
    await expect(writeClipboardText('After navigation')).resolves.toBe(false)
    expect(write).toHaveBeenCalledTimes(1)
  } finally {
    pending.resolve(true)
    await first
    unsubscribeReplacement()
  }
  expect(original).toHaveBeenCalledTimes(1)
  expect(replacement).toHaveBeenCalledTimes(1)
  expect(isWebClipboardWritePending()).toBe(false)
})

it.each(['false', 'reject', 'throw'] as const)('releases the shared write after a %s result', async outcome => {
  const write = jest.mocked(Clipboard.setStringAsync)
  const failure = new Error('Clipboard unavailable')
  if (outcome === 'throw') write.mockImplementationOnce(() => { throw failure })
  else if (outcome === 'reject') write.mockRejectedValueOnce(failure)
  else write.mockResolvedValueOnce(false)
  const result = writeClipboardText('Unavailable source')
  if (outcome === 'false') await expect(result).resolves.toBe(false)
  else await expect(result).rejects.toBe(failure)
  expect(isWebClipboardWritePending()).toBe(false)

  write.mockResolvedValueOnce(true)
  await expect(writeClipboardText('Retry source')).resolves.toBe(true)
  expect(write).toHaveBeenCalledTimes(2)
})

it.each(['android', 'ios'] as const)('preserves independent native writes on %s', async runtime => {
  jest.replaceProperty(Platform, 'OS', runtime)
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true)
  const first = writeClipboardText('First native copy')
  try {
    expect(write).toHaveBeenCalledWith('First native copy')
    expect(isWebClipboardWritePending()).toBe(false)
    await expect(writeClipboardText('Second native copy')).resolves.toBe(true)
    expect(write).toHaveBeenCalledTimes(2)
  } finally {
    pending.resolve(true)
    await first
  }
})

it('releases shared ownership when a pending notification fails before the write starts', async () => {
  const failure = new Error('Synthetic clipboard subscriber failure')
  const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  const unsubscribe = subscribeWebClipboardWrites(() => {
    if (isWebClipboardWritePending()) throw failure
  })
  try {
    await expect(writeClipboardText('Unstarted source')).rejects.toBe(failure)
    expect(write).not.toHaveBeenCalled()
    expect(isWebClipboardWritePending()).toBe(false)
  } finally {
    unsubscribe()
  }
  await expect(writeClipboardText('Retry source')).resolves.toBe(true)
  expect(write.mock.calls).toEqual([['Retry source']])
})

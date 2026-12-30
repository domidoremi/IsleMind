import * as FileSystem from 'expo-file-system/legacy'
import { InvalidUtf8ImportError, assertImportFileSizeByUri, deleteTemporaryImportCopy, exceedsUtf8ByteLimit, readBlobImportBase64, readUtf8ImportFile, readUtf8ImportFileWithSize } from './boundedImportFile'
import { readContentUriBytes } from './contentUriReader'

const mockReadBytes = jest.fn<Promise<Uint8Array>, []>()
const mockOpen = jest.fn()
let mockSize = 0
const encode = (value: string) => new TextEncoder().encode(value)
jest.mock('expo-file-system', () => ({
  FileMode: { ReadOnly: 'r' },
  File: class {
    size = mockSize
    bytes = mockReadBytes
    open = mockOpen
  },
}))
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: jest.fn(async () => undefined),
  getInfoAsync: jest.fn(),
}))
jest.mock('./contentUriReader', () => ({ readContentUriBytes: jest.fn() }))

const uri = 'content://synthetic-import/document/notes.txt'

it('does not delete a content provider source even when the picker was asked for a temporary copy', async () => {
  await deleteTemporaryImportCopy(uri, { assumeTemporaryCopy: true })
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

beforeEach(() => {
  mockSize = 0
  mockOpen.mockReset()
  mockReadBytes.mockReset()
  jest.mocked(FileSystem.getInfoAsync).mockReset().mockResolvedValue({ exists: false, uri, isDirectory: false })
  jest.mocked(readContentUriBytes).mockReset()
})

it.each(['web', 'native'] as const)('does not start a pre-cancelled %s import', async source => {
  const controller = new AbortController()
  const file = { size: 2, arrayBuffer: jest.fn(async () => encode('{}').buffer), slice: jest.fn() }
  controller.abort()

  await expect(readUtf8ImportFile(uri, {
    limitBytes: 8,
    signal: controller.signal,
    ...(source === 'web' ? { file } : {}),
  })).rejects.toMatchObject({ name: 'AbortError' })
  expect(file.arrayBuffer).not.toHaveBeenCalled()
  expect(FileSystem.getInfoAsync).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(readContentUriBytes).not.toHaveBeenCalled()
})

it.each(['text', 'arrayBuffer'] as const)('prioritizes cancellation when a web %s read later fails', async source => {
  const controller = new AbortController()
  const error = new Error('Web file read failed')
  let failRead!: (error: Error) => void
  let enterRead!: () => void
  const readStarted = new Promise<void>(resolve => { enterRead = resolve })
  const read = jest.fn(() => new Promise<never>((_resolve, reject) => {
    failRead = reject
    enterRead()
  }))
  const pending = source === 'text'
    ? readUtf8ImportFile(uri, { limitBytes: 8, signal: controller.signal, file: { size: 2, arrayBuffer: read, slice: jest.fn() } })
    : readBlobImportBase64({ size: 2, arrayBuffer: read }, 8, controller.signal)
  const outcome = pending.then(value => value, error => error)
  expect(await Promise.race([readStarted.then(() => true), outcome.then(() => false)])).toBe(true)

  controller.abort()
  failRead(error)

  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
  expect(read).toHaveBeenCalledTimes(1)
})

it.each(['text', 'arrayBuffer'] as const)('preserves an uncancelled web %s read failure', async source => {
  const controller = new AbortController()
  const error = new Error('Web file read failed')
  let failRead!: (error: Error) => void
  let enterRead!: () => void
  const readStarted = new Promise<void>(resolve => { enterRead = resolve })
  const read = jest.fn(() => new Promise<never>((_resolve, reject) => {
    failRead = reject
    enterRead()
  }))
  const pending = source === 'text'
    ? readUtf8ImportFile(uri, { limitBytes: 8, signal: controller.signal, file: { size: 2, arrayBuffer: read, slice: jest.fn() } })
    : readBlobImportBase64({ size: 2, arrayBuffer: read }, 8, controller.signal)
  const outcome = pending.then(value => value, error => error)
  expect(await Promise.race([readStarted.then(() => true), outcome.then(() => false)])).toBe(true)

  failRead(error)

  await expect(outcome).resolves.toBe(error)
  expect(read).toHaveBeenCalledTimes(1)
})

it('does not start a native read after cancellation during metadata resolution', async () => {
  const controller = new AbortController()
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({ exists: true, uri, size: 2, isDirectory: false, modificationTime: 0 })
  const pending = readUtf8ImportFile(uri, { limitBytes: 8, signal: controller.signal })
  controller.abort()

  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(FileSystem.getInfoAsync).toHaveBeenCalledWith(uri)
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(readContentUriBytes).not.toHaveBeenCalled()
})

it.each(['read', 'size check'] as const)('stops waiting for native metadata after %s cancellation', async operation => {
  const controller = new AbortController()
  let finishMetadata!: (info: Awaited<ReturnType<typeof FileSystem.getInfoAsync>>) => void
  const metadata = new Promise<Awaited<ReturnType<typeof FileSystem.getInfoAsync>>>(resolve => {
    finishMetadata = resolve
  })
  jest.mocked(FileSystem.getInfoAsync).mockReturnValueOnce(metadata)
  const pending = operation === 'read'
    ? readUtf8ImportFile(uri, { limitBytes: 8, signal: controller.signal })
    : assertImportFileSizeByUri(uri, { limitBytes: 8, signal: controller.signal })

  expect(FileSystem.getInfoAsync).toHaveBeenCalledWith(uri)
  controller.abort()

  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  finishMetadata({ exists: true, uri, size: 2, isDirectory: false, modificationTime: 0 })
  await metadata
  expect(mockReadBytes).not.toHaveBeenCalled()
})

it.each(['web', 'native', 'content fallback'] as const)('does not decode a late %s read after cancellation', async source => {
  const controller = new AbortController()
  let finishRead!: (bytes: ArrayBuffer) => void
  let enteredRead!: () => void
  const reachedRead = new Promise<void>(resolve => { enteredRead = resolve })
  const read = jest.fn(() => new Promise<ArrayBuffer>(resolve => {
    finishRead = resolve
    enteredRead()
  }))
  if (source === 'native') mockReadBytes.mockImplementationOnce(async () => new Uint8Array(await read()))
  if (source === 'content fallback') {
    mockReadBytes.mockRejectedValueOnce(new Error('Use the content reader'))
    jest.mocked(readContentUriBytes).mockImplementationOnce(read)
  }
  const decode = jest.spyOn(TextDecoder.prototype, 'decode')
  try {
    const pending = readUtf8ImportFile(uri, {
      size: 2,
      limitBytes: 8,
      signal: controller.signal,
      ...(source === 'web' ? { file: { size: 2, arrayBuffer: read, slice: jest.fn() } } : {}),
    })
    const finished = pending.then(value => value, error => error)
    expect(await Promise.race([reachedRead.then(() => true), finished.then(() => false)])).toBe(true)
    controller.abort()
    finishRead(encode('{}').buffer)

    await expect(finished).resolves.toMatchObject({ name: 'AbortError' })
    expect(decode).not.toHaveBeenCalled()
  } finally {
    decode.mockRestore()
  }
})

it('does not start the content fallback when a native read fails after cancellation', async () => {
  const controller = new AbortController()
  mockReadBytes.mockImplementationOnce(async () => {
    controller.abort()
    throw new Error('Native reader cannot open this content URI')
  })

  await expect(readUtf8ImportFile(uri, { size: 2, limitBytes: 8, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockReadBytes).toHaveBeenCalledTimes(1)
  expect(readContentUriBytes).not.toHaveBeenCalled()
})

it.each(['{}', '中'.repeat(3)])('rejects an oversized native result without trying another read yielding %s', async fallback => {
  mockReadBytes.mockResolvedValueOnce(encode('中'.repeat(3)))
  jest.mocked(readContentUriBytes).mockResolvedValueOnce(encode(fallback).buffer)

  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 8 })).rejects.toThrow('error.fileTooLarge')
  expect(mockReadBytes).toHaveBeenCalledTimes(1)
  expect(readContentUriBytes).not.toHaveBeenCalled()
})

it('preserves a native content URI read at the UTF-8 byte limit', async () => {
  mockReadBytes.mockResolvedValueOnce(encode('中文'))
  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 6 })).resolves.toBe('中文')
  expect(readContentUriBytes).not.toHaveBeenCalled()
})

it('keeps the content URI fallback for a native read failure with known file size', async () => {
  const signal = new AbortController().signal
  mockReadBytes.mockRejectedValueOnce(new Error('Native reader cannot open this content URI'))
  jest.mocked(readContentUriBytes).mockResolvedValueOnce(encode('中文').buffer)
  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 6, signal })).resolves.toBe('中文')
  expect(readContentUriBytes).toHaveBeenCalledWith(uri, signal)
})

it('checks the fallback result against the same UTF-8 byte limit', async () => {
  mockReadBytes.mockRejectedValueOnce(new Error('Native reader cannot open this content URI'))
  jest.mocked(readContentUriBytes).mockResolvedValueOnce(encode('中文').buffer)
  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 5 })).rejects.toThrow('error.fileTooLarge')
  expect(readContentUriBytes).toHaveBeenCalledTimes(1)
})

it('does not use an unbounded content fallback when no file size is known', async () => {
  mockReadBytes.mockRejectedValueOnce(new Error('Native reader cannot open this content URI'))
  await expect(readUtf8ImportFile(uri, { limitBytes: 8 })).rejects.toThrow('error.importReadFailed')
  expect(FileSystem.getInfoAsync).toHaveBeenCalledWith(uri)
  expect(readContentUriBytes).not.toHaveBeenCalled()
})

it('preserves the original error for a non-content file without trying the fallback', async () => {
  const error = new Error('File was removed')
  mockReadBytes.mockRejectedValueOnce(error)
  await expect(readUtf8ImportFile('file:///synthetic-cache/notes.txt', { size: 1, limitBytes: 8 })).rejects.toBe(error)
  expect(readContentUriBytes).not.toHaveBeenCalled()
})

it.each(['aé中😀', 'a\ud800b', 'a\udc00b', '𐀀😀', '\u007f\u0080\u07ff\u0800'])('checks the exact UTF-8 byte boundary after reading %j', async text => {
  const data = encode(text)
  const bytes = data.byteLength
  expect(exceedsUtf8ByteLimit(text, bytes)).toBe(false)
  expect(exceedsUtf8ByteLimit(text, bytes - 1)).toBe(true)
  const file = { size: 1, arrayBuffer: async () => data.buffer, slice: jest.fn() }
  await expect(readUtf8ImportFile('', { file, limitBytes: bytes })).resolves.toBe(new TextDecoder().decode(data))
  await expect(readUtf8ImportFile('', { file, limitBytes: bytes - 1 })).rejects.toThrow('error.fileTooLarge')
})

it('rejects oversized metadata before either reader runs', async () => {
  await expect(readUtf8ImportFile(uri, { size: 9, limitBytes: 8 })).rejects.toThrow('error.fileTooLarge')
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(readContentUriBytes).not.toHaveBeenCalled()
})

it.each([false, true])('rejects malformed content bytes without re-reading the data (fallback: %s)', async fallback => {
  const bytes = new Uint8Array([0x61, 0xc0, 0x80])
  if (fallback) mockReadBytes.mockRejectedValueOnce(new Error('Content reader needed'))
  else mockReadBytes.mockResolvedValueOnce(bytes)
  jest.mocked(readContentUriBytes).mockResolvedValueOnce(bytes.buffer)
  await expect(readUtf8ImportFile(uri, { size: 3, limitBytes: 3 })).rejects.toBeInstanceOf(InvalidUtf8ImportError)
  expect(mockReadBytes).toHaveBeenCalledTimes(1)
  expect(readContentUriBytes).toHaveBeenCalledTimes(fallback ? 1 : 0)
})

const chunkBytes = 256 * 1024
const backup = 'file:///cache/backup.json'

function openBackup(bytes: Uint8Array) {
  mockSize = bytes.length
  const handle = {
    offset: 0,
    size: bytes.length,
    close: jest.fn(),
    readBytes: jest.fn((length: number): Uint8Array => {
      const result = bytes.subarray(handle.offset, handle.offset + length)
      handle.offset += result.length
      return result
    }),
  }
  mockOpen.mockReturnValue(handle)
  return handle
}

it.each(['web', 'native'])('decodes a split character in a large %s file without reading a full binary copy', async platform => {
  const text = '\uFEFF' + 'a'.repeat(chunkBytes - 4) + '📚\uFFFD'
  const bytes = encode(text)
  const file = new File([bytes], 'text.md')
  const readAll = jest.spyOn(file, 'arrayBuffer')
  const handle = openBackup(bytes)
  const result = await readUtf8ImportFileWithSize(backup, {
    size: 1, limitBytes: bytes.length, ...(platform === 'web' ? { file } : {}),
  })
  expect(result).toEqual({ text, size: bytes.length })
  expect(readAll).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
  if (platform === 'native') {
    expect(mockOpen).toHaveBeenCalledWith('r')
    expect(handle.readBytes).toHaveBeenCalledTimes(2)
    expect(handle.close).toHaveBeenCalledTimes(1)
  } else expect(mockOpen).not.toHaveBeenCalled()
})

it('checks the local file size before loading an underreported backup', async () => {
  mockSize = chunkBytes + 1
  await expect(readUtf8ImportFile(backup, { size: 1, limitBytes: chunkBytes })).rejects.toThrow('error.fileTooLarge')
  expect(mockOpen).not.toHaveBeenCalled()
  expect(mockReadBytes).not.toHaveBeenCalled()
})

it.each(['invalid end', 'invalid start', 'short read', 'size changed', 'read failed', 'cancel'])(
  'closes a large backup without returning partial text: %s', async failure => {
    const controller = new AbortController()
    const bytes = new Uint8Array(chunkBytes + 1).fill(0x61)
    const handle = openBackup(bytes)
    if (failure === 'invalid end') bytes[chunkBytes] = 0xe4
    if (failure === 'invalid start') bytes[0] = 0xff
    if (failure === 'short read') handle.readBytes.mockImplementationOnce(() => {
      handle.offset = chunkBytes - 1
      return bytes.subarray(0, chunkBytes)
    })
    if (failure === 'size changed') handle.size++
    if (failure === 'read failed') handle.readBytes.mockImplementationOnce(() => { throw new Error('I/O failed') })
    if (failure === 'cancel') handle.readBytes.mockImplementationOnce(() => {
      handle.offset = chunkBytes
      queueMicrotask(() => controller.abort())
      return bytes.subarray(0, chunkBytes)
    })
    const pending = readUtf8ImportFile(backup, { size: bytes.length, limitBytes: bytes.length, signal: controller.signal })
    if (failure === 'cancel') await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    else if (failure.startsWith('invalid')) await expect(pending).rejects.toBeInstanceOf(InvalidUtf8ImportError)
    else await expect(pending).rejects.toThrow(failure === 'read failed' ? 'I/O failed' : 'error.importReadFailed')
    expect(handle.close).toHaveBeenCalledTimes(1)
    expect(handle.readBytes).toHaveBeenCalledTimes(failure === 'invalid end' || failure === 'size changed' ? 2 : 1)
    expect(mockReadBytes).not.toHaveBeenCalled()
  },
)

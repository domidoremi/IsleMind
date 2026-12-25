import * as FileSystem from 'expo-file-system/legacy'
import { assertImportFileSizeByUri, readBlobImportBase64, readUtf8ImportFile } from './boundedImportFile'
import { readContentUriUtf8 } from './contentUriReader'

jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(),
  getInfoAsync: jest.fn(),
  EncodingType: { UTF8: 'utf8' },
}))
jest.mock('./contentUriReader', () => ({ readContentUriUtf8: jest.fn() }))

const uri = 'content://synthetic-import/document/notes.txt'

beforeEach(() => {
  jest.mocked(FileSystem.readAsStringAsync).mockReset()
  jest.mocked(FileSystem.getInfoAsync).mockReset().mockResolvedValue({ exists: false, uri, isDirectory: false })
  jest.mocked(readContentUriUtf8).mockReset()
})

it.each(['web', 'native'] as const)('does not start a pre-cancelled %s import', async source => {
  const controller = new AbortController()
  const file = { size: 2, text: jest.fn(async () => '{}') }
  controller.abort()

  await expect(readUtf8ImportFile(uri, {
    limitBytes: 8,
    signal: controller.signal,
    ...(source === 'web' ? { file } : {}),
  })).rejects.toMatchObject({ name: 'AbortError' })
  expect(file.text).not.toHaveBeenCalled()
  expect(FileSystem.getInfoAsync).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(readContentUriUtf8).not.toHaveBeenCalled()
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
    ? readUtf8ImportFile(uri, { limitBytes: 8, signal: controller.signal, file: { size: 2, text: read } })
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
    ? readUtf8ImportFile(uri, { limitBytes: 8, signal: controller.signal, file: { size: 2, text: read } })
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
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(readContentUriUtf8).not.toHaveBeenCalled()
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
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it.each(['web', 'native', 'content fallback'] as const)('does not encode a late %s read after cancellation', async source => {
  const controller = new AbortController()
  let finishRead!: (text: string) => void
  let enteredRead!: () => void
  const reachedRead = new Promise<void>(resolve => { enteredRead = resolve })
  const read = jest.fn(() => new Promise<string>(resolve => {
    finishRead = resolve
    enteredRead()
  }))
  if (source === 'native') jest.mocked(FileSystem.readAsStringAsync).mockImplementationOnce(read)
  if (source === 'content fallback') {
    jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('Use the content reader'))
    jest.mocked(readContentUriUtf8).mockImplementationOnce(read)
  }
  const encode = jest.spyOn(TextEncoder.prototype, 'encode')
  try {
    const pending = readUtf8ImportFile(uri, {
      size: 2,
      limitBytes: 8,
      signal: controller.signal,
      ...(source === 'web' ? { file: { size: 2, text: read } } : {}),
    })
    const finished = pending.then(value => value, error => error)
    expect(await Promise.race([reachedRead.then(() => true), finished.then(() => false)])).toBe(true)
    controller.abort()
    finishRead('{}')

    await expect(finished).resolves.toMatchObject({ name: 'AbortError' })
    expect(encode).not.toHaveBeenCalled()
  } finally {
    encode.mockRestore()
  }
})

it('does not start the content fallback when a native read fails after cancellation', async () => {
  const controller = new AbortController()
  jest.mocked(FileSystem.readAsStringAsync).mockImplementationOnce(async () => {
    controller.abort()
    throw new Error('Native reader cannot open this content URI')
  })

  await expect(readUtf8ImportFile(uri, { size: 2, limitBytes: 8, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledTimes(1)
  expect(readContentUriUtf8).not.toHaveBeenCalled()
})

it.each(['{}', '中'.repeat(3)])('rejects an oversized native result without trying another read yielding %s', async fallback => {
  jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce('中'.repeat(3))
  jest.mocked(readContentUriUtf8).mockResolvedValueOnce(fallback)

  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 8 })).rejects.toThrow('error.fileTooLarge')
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledTimes(1)
  expect(readContentUriUtf8).not.toHaveBeenCalled()
})

it('preserves a native content URI read at the UTF-8 byte limit', async () => {
  jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce('中文')
  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 6 })).resolves.toBe('中文')
  expect(readContentUriUtf8).not.toHaveBeenCalled()
})

it('keeps the content URI fallback for a native read failure with known file size', async () => {
  const signal = new AbortController().signal
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('Native reader cannot open this content URI'))
  jest.mocked(readContentUriUtf8).mockResolvedValueOnce('中文')
  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 6, signal })).resolves.toBe('中文')
  expect(readContentUriUtf8).toHaveBeenCalledWith(uri, signal)
})

it('checks the fallback result against the same UTF-8 byte limit', async () => {
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('Native reader cannot open this content URI'))
  jest.mocked(readContentUriUtf8).mockResolvedValueOnce('中文')
  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 5 })).rejects.toThrow('error.fileTooLarge')
  expect(readContentUriUtf8).toHaveBeenCalledTimes(1)
})

it('does not use an unbounded content fallback when no file size is known', async () => {
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('Native reader cannot open this content URI'))
  await expect(readUtf8ImportFile(uri, { limitBytes: 8 })).rejects.toThrow('error.importReadFailed')
  expect(FileSystem.getInfoAsync).toHaveBeenCalledWith(uri)
  expect(readContentUriUtf8).not.toHaveBeenCalled()
})

it('preserves the original error for a non-content file without trying the fallback', async () => {
  const error = new Error('File was removed')
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(error)
  await expect(readUtf8ImportFile('file:///synthetic-cache/notes.txt', { size: 1, limitBytes: 8 })).rejects.toBe(error)
  expect(readContentUriUtf8).not.toHaveBeenCalled()
})

it.each(['aé中😀', 'a\ud800b', 'a\udc00b', '𐀀😀', '\u007f\u0080\u07ff\u0800'])('checks the exact UTF-8 byte boundary after reading %j', async text => {
  const bytes = new TextEncoder().encode(text).byteLength
  const file = { size: 1, text: async () => text }
  await expect(readUtf8ImportFile('', { file, limitBytes: bytes })).resolves.toBe(text)
  await expect(readUtf8ImportFile('', { file, limitBytes: bytes - 1 })).rejects.toThrow('error.fileTooLarge')
})

it('rejects oversized metadata before either reader runs', async () => {
  await expect(readUtf8ImportFile(uri, { size: 9, limitBytes: 8 })).rejects.toThrow('error.fileTooLarge')
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(readContentUriUtf8).not.toHaveBeenCalled()
})

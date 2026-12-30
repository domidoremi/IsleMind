import * as DocumentPicker from 'expo-document-picker'
import * as Crypto from 'expo-crypto'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'
import { publishPortableJsonFileToDownloads } from './androidDownloadsPublisher'
import { readContentUriBytes } from './contentUriReader'
import { createExpoPortableDataTransferPort } from './expoPortableDataTransfer'

jest.mock('react-native', () => ({ Platform: { OS: 'web' } }))
jest.mock('expo-crypto', () => ({ getRandomBytes: jest.fn() }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
const encode = (text: string) => new TextEncoder().encode(text)
const mockReadBytes = jest.fn<Promise<Uint8Array>, []>()
jest.mock('expo-file-system', () => ({ File: class { size = 0; bytes = mockReadBytes } }))
jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(), writeAsStringAsync: jest.fn(), deleteAsync: jest.fn(async () => undefined), EncodingType: { UTF8: 'utf8' },
  documentDirectory: 'file:///documents/',
}))
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(), shareAsync: jest.fn() }))
jest.mock('./androidDownloadsPublisher', () => ({ publishPortableJsonFileToDownloads: jest.fn() }))
jest.mock('./contentUriReader', () => ({ readContentUriBytes: jest.fn() }))

const port = createExpoPortableDataTransferPort({ maxImportBytes: 64, exportDialogTitle: () => 'Export', now: () => new Date('2026-10-08T00:00:00Z') })
beforeEach(() => {
  jest.clearAllMocks()
  mockReadBytes.mockReset()
  jest.mocked(readContentUriBytes).mockReset()
  jest.mocked(Crypto.getRandomBytes).mockReset()
    .mockReturnValueOnce(new Uint8Array(16).fill(1))
    .mockReturnValueOnce(new Uint8Array(16).fill(2))
})

const createBrowserPickerInput = () => Object.assign(new EventTarget(), {
  files: [] as Pick<File, 'size' | 'arrayBuffer'>[], showPicker: jest.fn(), click: jest.fn(), remove: jest.fn(),
})

describe('browser backup selection', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  let input: ReturnType<typeof createBrowserPickerInput>
  const createElement = jest.fn()

  beforeEach(() => {
    input = createBrowserPickerInput()
    createElement.mockReset().mockReturnValue(input)
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement, body: { appendChild: jest.fn() } } })
  })

  afterEach(() => {
    if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
    else Reflect.deleteProperty(globalThis, 'document')
  })

  it('reads the selected local File without invoking Expo or its filesystem', async () => {
    const file = { size: 13, arrayBuffer: jest.fn(async () => encode('{"version":1}').buffer) }
    const selection = port.selectJsonFile()
    input.files = [file]
    input.dispatchEvent(new Event('change'))
    await expect(selection).resolves.toEqual({ ok: true, json: '{"version":1}' })
    expect(file.arrayBuffer).toHaveBeenCalledTimes(1)
    expect(input.remove).toHaveBeenCalledTimes(1)
    expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
    expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
    expect(mockReadBytes).not.toHaveBeenCalled()
  })

  it('rejects malformed bytes inside a JSON string and accepts a valid replacement character on retry', async () => {
    const damaged = new File(['{"text":"', new Uint8Array([0xd6, 0xd0]), '"}'], 'backup.json')
    const selection = port.selectJsonFile()
    input.files = [damaged]
    input.dispatchEvent(new Event('change'))
    await expect(selection).resolves.toEqual({ ok: false, reason: 'read_failed' })
    expect(input.remove).toHaveBeenCalledTimes(1)

    const retryInput = createBrowserPickerInput()
    createElement.mockReturnValueOnce(retryInput)
    const retry = port.selectJsonFile()
    const json = '{"text":"原文\uFFFD"}'
    retryInput.files = [new File([json], 'intact.json')]
    retryInput.dispatchEvent(new Event('change'))
    await expect(retry).resolves.toEqual({ ok: true, json })
    expect(retryInput.remove).toHaveBeenCalledTimes(1)
  })

  it('enforces the actual UTF-8 size when the file metadata understates it', async () => {
    const selection = port.selectJsonFile()
    input.files = [{ size: 1, arrayBuffer: jest.fn(async () => encode('中'.repeat(30)).buffer) }]
    input.dispatchEvent(new Event('change'))
    await expect(selection).resolves.toEqual({ ok: false, reason: 'file_too_large' })
  })

  it('cancels a silent picker, ignores late selection, and permits a fresh attempt', async () => {
    const controller = new AbortController()
    const blocked = port.selectJsonFile({ signal: controller.signal })
    expect(input.showPicker).toHaveBeenCalledTimes(1)
    controller.abort()
    await expect(blocked).resolves.toEqual({ ok: false, reason: 'operation_cancelled' })
    expect(input.remove).toHaveBeenCalledTimes(1)

    const second = createBrowserPickerInput()
    createElement.mockReturnValueOnce(second)
    const retry = port.selectJsonFile()
    const lateFile = { size: 2, arrayBuffer: jest.fn(async () => encode('{}').buffer) }
    input.files = [lateFile]
    input.dispatchEvent(new Event('change'))
    input.dispatchEvent(new Event('cancel'))
    expect(lateFile.arrayBuffer).not.toHaveBeenCalled()
    expect(input.remove).toHaveBeenCalledTimes(1)
    second.files = [{ size: 2, arrayBuffer: async () => encode('[]').buffer }]
    second.dispatchEvent(new Event('change'))
    await expect(retry).resolves.toEqual({ ok: true, json: '[]' })
  })

  it('reports picker denial and releases the input', async () => {
    input.showPicker.mockImplementationOnce(() => { throw new DOMException('Picker blocked', 'NotAllowedError') })
    await expect(port.selectJsonFile()).resolves.toEqual({ ok: false, reason: 'picker_failed' })
    expect(input.remove).toHaveBeenCalledTimes(1)
  })

  it('does not wait for or decode a stalled local read after cancellation', async () => {
    let finishRead!: (bytes: ArrayBuffer) => void
    const read = new Promise<ArrayBuffer>(resolve => { finishRead = resolve })
    const arrayBuffer = jest.fn(() => read)
    const controller = new AbortController()
    const decode = jest.spyOn(TextDecoder.prototype, 'decode')
    try {
      const selection = port.selectJsonFile({ signal: controller.signal })
      input.files = [{ size: 2, arrayBuffer }]
      input.dispatchEvent(new Event('change'))
      expect(arrayBuffer).toHaveBeenCalledTimes(1)
      expect(input.remove).toHaveBeenCalledTimes(1)

      controller.abort()
      await expect(selection).resolves.toEqual({ ok: false, reason: 'operation_cancelled' })
      finishRead(encode('{}').buffer)
      await read
      expect(decode).not.toHaveBeenCalled()
      expect(input.remove).toHaveBeenCalledTimes(1)
    } finally {
      decode.mockRestore()
    }
  })

  it('handles native browser cancellation and releases the input', async () => {
    const selection = port.selectJsonFile()
    input.dispatchEvent(new Event('cancel'))
    await expect(selection).resolves.toEqual({ ok: false, reason: 'selection_cancelled' })
    expect(input.remove).toHaveBeenCalledTimes(1)
  })
})

it.each(['dismissed', 'empty', 'rejected', 'selected'] as const)(
  'preserves operation cancellation when the pending native picker is %s',
  async stage => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const controller = new AbortController()
    const uri = 'file:///cache/cancelled-backup.json'
    let finishPicker!: (result: DocumentPicker.DocumentPickerResult) => void
    let rejectPicker!: (error: Error) => void
    jest.mocked(DocumentPicker.getDocumentAsync).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishPicker = resolve
      rejectPicker = reject
    }))
    try {
      const selection = port.selectJsonFile({ signal: controller.signal })
      expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledTimes(1)
      controller.abort()
      if (stage === 'rejected') rejectPicker(new Error('Native picker failed after cancellation'))
      else finishPicker(stage === 'dismissed' ? { canceled: true, assets: null } : {
        canceled: false,
        assets: stage === 'selected' ? [{ name: 'backup.json', uri, size: 2, lastModified: 0 }] : [],
      })

      await expect(selection).resolves.toEqual({ ok: false, reason: 'operation_cancelled' })
      expect(mockReadBytes).not.toHaveBeenCalled()
      expect(readContentUriBytes).not.toHaveBeenCalled()
      if (stage === 'selected') expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
      else expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    } finally {
      jest.mocked(DocumentPicker.getDocumentAsync).mockReset()
      platform.restore()
    }
  },
)

it.each(['dismissed', 'rejected'] as const)('preserves the uncancelled native picker %s result', async stage => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  try {
    if (stage === 'rejected') jest.mocked(DocumentPicker.getDocumentAsync).mockRejectedValueOnce(new Error('Native picker failed'))
    else jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: true, assets: null })
    await expect(port.selectJsonFile()).resolves.toEqual({
      ok: false, reason: stage === 'rejected' ? 'picker_failed' : 'selection_cancelled',
    })
    expect(mockReadBytes).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  } finally {
    jest.mocked(DocumentPicker.getDocumentAsync).mockReset()
    platform.restore()
  }
})

it('returns cancellation before a silent native picker closes and cleans up its late selection', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const controller = new AbortController()
  const uri = 'file:///cache/late-cancelled-backup.json'
  let finishPicker!: (result: DocumentPicker.DocumentPickerResult) => void
  let finishCleanup!: () => void
  const cleaned = new Promise<void>(resolve => { finishCleanup = resolve })
  jest.mocked(DocumentPicker.getDocumentAsync).mockImplementationOnce(() => new Promise(resolve => { finishPicker = resolve }))
  jest.mocked(FileSystem.deleteAsync).mockImplementationOnce(async () => { finishCleanup() })
  const settled = jest.fn()
  try {
    const selection = port.selectJsonFile({ signal: controller.signal })
    void selection.then(settled)
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(settled).toHaveBeenCalledWith({ ok: false, reason: 'operation_cancelled' })
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    finishPicker({ canceled: false, assets: [{ name: 'backup.json', uri, size: 2, lastModified: 0 }] })
    await cleaned
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
    expect(mockReadBytes).not.toHaveBeenCalled()
    expect(readContentUriBytes).not.toHaveBeenCalled()
    expect(settled).toHaveBeenCalledTimes(1)
  } finally {
    finishPicker({ canceled: true, assets: null })
    jest.mocked(DocumentPicker.getDocumentAsync).mockReset()
    jest.mocked(FileSystem.deleteAsync).mockReset().mockResolvedValue(undefined)
    platform.restore()
  }
})

it.each([false, true])('returns cancellation during a native content read, permits retry and cleans up only after the old read settles (failed: %s)', async failed => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const controller = new AbortController()
  const oldUri = 'file:///cache/cancelled-reading-backup.json'
  const retryUri = 'file:///cache/retry-backup.json'
  let finishRead!: (bytes: Uint8Array) => void
  let failRead!: (error: Error) => void
  let beginRead!: () => void
  let finishCleanup!: () => void
  const enteredRead = new Promise<void>(resolve => { beginRead = resolve })
  const cleaned = new Promise<void>(resolve => { finishCleanup = resolve })
  jest.mocked(DocumentPicker.getDocumentAsync)
    .mockResolvedValueOnce({ canceled: false, assets: [{ name: 'backup.json', uri: oldUri, size: 2, lastModified: 0 }] })
    .mockResolvedValueOnce({ canceled: false, assets: [{ name: 'retry.json', uri: retryUri, size: 2, lastModified: 0 }] })
  mockReadBytes
    .mockImplementationOnce(() => { beginRead(); return new Promise((resolve, reject) => { finishRead = resolve; failRead = reject }) })
    .mockResolvedValueOnce(encode('[]'))
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async uri => { if (uri === oldUri) finishCleanup() })
  const settled = jest.fn()
  try {
    const selection = port.selectJsonFile({ signal: controller.signal })
    void selection.then(settled)
    await enteredRead
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(settled).toHaveBeenCalledWith({ ok: false, reason: 'operation_cancelled' })
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    await expect(port.selectJsonFile()).resolves.toEqual({ ok: true, json: '[]' })
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(retryUri, { idempotent: true })
    expect(FileSystem.deleteAsync).not.toHaveBeenCalledWith(oldUri, expect.anything())
    if (failed) failRead(new Error('Cancelled native read failed late'))
    else finishRead(encode('{}'))
    await cleaned
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(oldUri, { idempotent: true })
    expect(readContentUriBytes).not.toHaveBeenCalled()
    expect(settled).toHaveBeenCalledTimes(1)
  } finally {
    finishRead(encode('{}'))
    jest.mocked(DocumentPicker.getDocumentAsync).mockReset()
    mockReadBytes.mockReset()
    jest.mocked(FileSystem.deleteAsync).mockReset().mockResolvedValue(undefined)
    platform.restore()
  }
})

it('preserves the native picker, bounded read, and temporary-copy cleanup', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const uri = 'file:///cache/qa.json'
  try {
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{ name: 'qa.json', uri, size: 2, lastModified: 0 }] })
    mockReadBytes.mockResolvedValueOnce(encode('{}'))
    await expect(port.selectJsonFile()).resolves.toEqual({ ok: true, json: '{}' })
    expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledWith(expect.objectContaining({ copyToCacheDirectory: true }))
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
  } finally {
    platform.restore()
  }
})

it('does not pass damaged JSON to the restore flow and still removes the cached copy', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const uri = 'file:///cache/damaged.json'
  try {
    const bytes = new Uint8Array([...encode('{"text":"'), 0xff, ...encode('"}')])
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{ name: 'backup.json', uri, size: bytes.length, lastModified: 0 }] })
    mockReadBytes.mockResolvedValueOnce(bytes)
    await expect(port.selectJsonFile()).resolves.toEqual({ ok: false, reason: 'read_failed' })
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
  } finally {
    platform.restore()
  }
})

it('reports oversized content, keeps the original URI and permits a fresh selection', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const uri = 'content://synthetic-import/document/backup.json'
  try {
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({ canceled: false, assets: [{ name: 'backup.json', uri, size: 1, lastModified: 0 }] })
    mockReadBytes.mockResolvedValueOnce(encode('中'.repeat(22))).mockResolvedValueOnce(encode('{}'))
    jest.mocked(readContentUriBytes).mockResolvedValueOnce(encode('{}').buffer)

    await expect(port.selectJsonFile()).resolves.toEqual({ ok: false, reason: 'file_too_large' })
    expect(readContentUriBytes).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    await expect(port.selectJsonFile()).resolves.toEqual({ ok: true, json: '{}' })
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  } finally {
    jest.mocked(DocumentPicker.getDocumentAsync).mockReset()
    platform.restore()
  }
})

it.each([64, 65])('reports whether the complete %i-byte Android export can be selected for import', async bytes => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const json = JSON.stringify('中'.repeat(18) + '😀'.repeat(2) + (bytes === 65 ? '!' : ''))
  expect(new TextEncoder().encode(json).byteLength).toBe(bytes)
  try {
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValueOnce(null)
    jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(true)
    const result = await port.exportJsonFile(json)
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(result.uri, json, { encoding: 'utf8' })
    expect(result).toEqual(bytes === 64 ? { uri: result.uri } : { uri: result.uri, importLimitExceeded: true })

    const uri = 'file:///cache/selected.json'
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{ name: 'selected.json', uri, size: bytes, lastModified: 0 }] })
    if (bytes === 64) mockReadBytes.mockResolvedValueOnce(encode(json))
    await expect(port.selectJsonFile()).resolves.toEqual(bytes === 64 ? { ok: true, json } : { ok: false, reason: 'file_too_large' })
    expect(mockReadBytes).toHaveBeenCalledTimes(bytes === 64 ? 1 : 0)
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
  } finally {
    platform.restore()
  }
})

it.each(['unavailable', 'availability error', 'share sheet error'] as const)('preserves the Android Downloads result when sharing is %s', async stage => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const json = '{"savedDocuments":[{"id":"synthetic-doc","body":"Keep the exact document body."}]}'
  const filename = `islemind-export-2026-10-08T00-00-00-000Z-${'01'.repeat(16)}.json`
  const uri = `file:///documents/${filename}`
  const publicUri = 'content://media/external_primary/downloads/73'
  const failure = new Error('System share is unavailable')
  try {
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValueOnce(publicUri)
    if (stage === 'unavailable') jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(false)
    else if (stage === 'availability error') jest.mocked(Sharing.isAvailableAsync).mockRejectedValueOnce(failure)
    else {
      jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(true)
      jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(failure)
    }

    await expect(port.exportJsonFile(json)).resolves.toEqual({ uri, publicUri, sharingFailed: true, importLimitExceeded: true })
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(uri, json, { encoding: 'utf8' })
    expect(publishPortableJsonFileToDownloads).toHaveBeenCalledTimes(1)
    expect(publishPortableJsonFileToDownloads).toHaveBeenCalledWith(uri, filename)
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(stage === 'share sheet error' ? 1 : 0)
    if (stage === 'share sheet error') expect(Sharing.shareAsync).toHaveBeenCalledWith(uri, expect.any(Object))
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  } finally {
    platform.restore()
  }
})

it('reports the Android sharing error if no Downloads file was published', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const failure = new Error('No share sheet')
  try {
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValueOnce(null)
    jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(true)
    jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(failure)
    await expect(port.exportJsonFile('{}')).rejects.toBe(failure)
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  } finally {
    platform.restore()
  }
})

it.each(['unavailable', 'availability error'] as const)('removes only the unshared export when sharing returns %s without a Downloads receipt', async stage => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const previousUri = 'file:///documents/islemind-export-previous.json'
  const files = new Map([[previousUri, 'previous backup']])
  const failure = new Error('Could not check sharing')
  let finishCheck!: () => void
  const checking = new Promise<void>(resolve => { finishCheck = resolve })
  try {
    jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, json) => { files.set(uri, json) })
    jest.mocked(FileSystem.deleteAsync).mockImplementationOnce(async uri => { files.delete(uri) })
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValue(null)
    jest.mocked(Sharing.isAvailableAsync).mockImplementationOnce(async () => {
      await checking
      if (stage === 'availability error') throw failure
      return false
    }).mockResolvedValueOnce(true)

    const pending = port.exportJsonFile('{"version":1}')
    const other = await port.exportJsonFile('{"version":2}')
    const failedUri = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][0]
    expect(files.get(failedUri)).toBe('{"version":1}')
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    finishCheck()
    if (stage === 'availability error') await expect(pending).rejects.toBe(failure)
    else await expect(pending).rejects.toThrow('The export could not be saved to Downloads or shared.')

    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(failedUri, { idempotent: true })
    expect(files).toEqual(new Map([[previousUri, 'previous backup'], [other.uri, '{"version":2}']]))
    expect(publishPortableJsonFileToDownloads).toHaveBeenCalledTimes(2)
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
    expect(Sharing.shareAsync).toHaveBeenCalledWith(other.uri, expect.any(Object))
  } finally {
    finishCheck()
    jest.mocked(FileSystem.writeAsStringAsync).mockReset()
    jest.mocked(publishPortableJsonFileToDownloads).mockReset()
    jest.mocked(Sharing.isAvailableAsync).mockReset()
    jest.mocked(FileSystem.deleteAsync).mockReset().mockResolvedValue(undefined)
    platform.restore()
  }
})

it('reports failed cleanup without masking the original sharing availability error', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const failure = new Error('Could not check sharing')
  const cleanupError = new Error('file is locked')
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValueOnce(null)
    jest.mocked(Sharing.isAvailableAsync).mockRejectedValueOnce(failure)
    jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(cleanupError)
    await expect(port.exportJsonFile('{}')).rejects.toBe(failure)
    expect(warn).toHaveBeenCalledWith('Failed to remove an unshared backup export.', cleanupError)
    expect(Sharing.shareAsync).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
    jest.mocked(FileSystem.deleteAsync).mockReset().mockResolvedValue(undefined)
    platform.restore()
  }
})

it('keeps the private source when cancelled during the sharing check without a Downloads receipt', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const controller = new AbortController()
  try {
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValueOnce(null)
    jest.mocked(Sharing.isAvailableAsync).mockImplementationOnce(async () => { controller.abort(); return false })
    await expect(port.exportJsonFile('{}', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    expect(Sharing.shareAsync).not.toHaveBeenCalled()
  } finally {
    platform.restore()
  }
})

it('preserves both native backups exported at the same injected time', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const files = new Map<string, string>()
  try {
    jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, json) => { files.set(uri, json) })
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValue(null)
    jest.mocked(Sharing.isAvailableAsync).mockResolvedValue(true)
    const first = await port.exportJsonFile('{"version":1}')
    const second = await port.exportJsonFile('{"version":2}')
    expect(second.uri).not.toBe(first.uri)
    expect(files.get(first.uri)).toBe('{"version":1}')
    expect(files.get(second.uri)).toBe('{"version":2}')
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  } finally {
    jest.mocked(FileSystem.writeAsStringAsync).mockReset()
    jest.mocked(publishPortableJsonFileToDownloads).mockReset()
    jest.mocked(Sharing.isAvailableAsync).mockReset()
    platform.restore()
  }
})

it('removes only an incomplete backup write before publication or sharing, then permits a retry', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const previousUri = 'file:///documents/islemind-export-previous.json'
  const files = new Map([[previousUri, 'previous backup']])
  const failure = new Error('disk full')
  try {
    jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async uri => {
      files.set(uri, 'partial write')
      throw failure
    })
    jest.mocked(FileSystem.deleteAsync).mockImplementation(async uri => { files.delete(uri) })
    await expect(port.exportJsonFile('{"version":1}')).rejects.toBe(failure)
    const failedUri = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][0]
    expect(files).toEqual(new Map([[previousUri, 'previous backup']]))
    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(failedUri, { idempotent: true })
    expect(publishPortableJsonFileToDownloads).not.toHaveBeenCalled()
    expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
    expect(Sharing.shareAsync).not.toHaveBeenCalled()

    jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, json) => { files.set(uri, json) })
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValueOnce(null)
    jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(true)
    const retry = await port.exportJsonFile('{"version":2}')
    expect(retry.uri).not.toBe(failedUri)
    expect(files.get(retry.uri)).toBe('{"version":2}')
    expect(files.get(previousUri)).toBe('previous backup')
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
  } finally {
    jest.mocked(FileSystem.writeAsStringAsync).mockReset()
    jest.mocked(FileSystem.deleteAsync).mockReset().mockResolvedValue(undefined)
    platform.restore()
  }
})

it.each(['resolved', 'rejected'] as const)('retains the backup share source while pending and after sharing is %s', async outcome => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  let resolveShare!: () => void
  let rejectShare!: (error: Error) => void
  let enteredShare!: () => void
  const reachedShare = new Promise<void>(resolve => { enteredShare = resolve })
  const failure = new Error('share sheet error')
  try {
    jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValueOnce(null)
    jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(true)
    jest.mocked(Sharing.shareAsync).mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      resolveShare = resolve
      rejectShare = reject
      enteredShare()
    }))
    const pending = port.exportJsonFile('{}')
    const finished = pending.then(value => value, error => error)
    expect(await Promise.race([reachedShare.then(() => true), finished.then(() => false)])).toBe(true)
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    if (outcome === 'resolved') resolveShare()
    else rejectShare(failure)
    const result = await finished
    if (outcome === 'resolved') expect(result).toEqual({ uri: jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][0] })
    else expect(result).toBe(failure)
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  } finally {
    platform.restore()
  }
})

it('preserves the backup write error and reports when its incomplete file cannot be removed', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const writeError = new Error('disk full')
  const cleanupError = new Error('file is locked')
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    jest.mocked(FileSystem.writeAsStringAsync).mockRejectedValueOnce(writeError)
    jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(cleanupError)
    await expect(port.exportJsonFile('{}')).rejects.toBe(writeError)
    expect(warn).toHaveBeenCalledWith('Failed to remove an incomplete backup export.', cleanupError)
    expect(publishPortableJsonFileToDownloads).not.toHaveBeenCalled()
    expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
    expect(Sharing.shareAsync).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
    platform.restore()
  }
})

it.each(['file write', 'Downloads publication', 'sharing availability', 'share sheet'] as const)('stops later Android export effects when cancelled during %s', async stage => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const controller = new AbortController()
  const json = '{"savedDocuments":[{"id":"synthetic-doc","body":"Original\u2028text"}]}'
  let entered!: () => void
  let release!: () => void
  const reachedStage = new Promise<void>(resolve => { entered = resolve })
  const resume = new Promise<void>(resolve => { release = resolve })
  const pause = async <Value>(current: typeof stage, result: Value) => {
    if (stage === current) { entered(); await resume }
    return result
  }
  try {
    jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(() => pause('file write', undefined))
    jest.mocked(publishPortableJsonFileToDownloads).mockImplementation(() => pause('Downloads publication', 'content://media/downloads/fixture'))
    jest.mocked(Sharing.isAvailableAsync).mockImplementation(() => pause('sharing availability', true))
    jest.mocked(Sharing.shareAsync).mockImplementation(() => pause('share sheet', undefined))
    const pending = port.exportJsonFile(json, { signal: controller.signal })
    const finished = pending.then(() => undefined, error => error)
    expect(await Promise.race([reachedStage.then(() => true), finished.then(() => false)])).toBe(true)
    controller.abort()
    release()
    await expect(finished).resolves.toMatchObject({ name: 'AbortError' })
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
    expect(jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]).toBe(json)
    expect(publishPortableJsonFileToDownloads).toHaveBeenCalledTimes(stage === 'file write' ? 0 : 1)
    expect(Sharing.isAvailableAsync).toHaveBeenCalledTimes(stage === 'sharing availability' || stage === 'share sheet' ? 1 : 0)
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(stage === 'share sheet' ? 1 : 0)
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  } finally {
    release()
    jest.mocked(FileSystem.writeAsStringAsync).mockReset()
    jest.mocked(publishPortableJsonFileToDownloads).mockReset()
    jest.mocked(Sharing.isAvailableAsync).mockReset()
    jest.mocked(Sharing.shareAsync).mockReset()
    platform.restore()
  }
})

it.each([false, true])('exports through a browser download and releases its temporary blob URL (oversized: %s)', async oversized => {
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  const link = { href: '', download: '', click: jest.fn(), remove: jest.fn() }
  const appendChild = jest.fn()
  const createObjectURL = jest.fn(() => 'blob:qa-export')
  const revokeObjectURL = jest.fn()
  jest.useFakeTimers()
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => link, body: { appendChild } } })
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    const json = oversized ? JSON.stringify('😀'.repeat(16)) : '{"version":1}'
    await expect(port.exportJsonFile(json)).resolves.toEqual({ uri: 'blob:qa-export', ...(oversized ? { importLimitExceeded: true } : {}) })
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(link.download).toBe(`islemind-export-2026-10-08T00-00-00-000Z-${'01'.repeat(16)}.json`)
    expect(appendChild).toHaveBeenCalledWith(link)
    expect(link.click).toHaveBeenCalledTimes(1)
    expect(link.remove).toHaveBeenCalledTimes(1)
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    jest.advanceTimersByTime(30_000)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:qa-export')
  } finally {
    jest.useRealTimers()
    for (const [target, key, descriptor] of [[globalThis, 'document', documentDescriptor], [URL, 'createObjectURL', createDescriptor], [URL, 'revokeObjectURL', revokeDescriptor]] as const) {
      if (descriptor) Object.defineProperty(target, key, descriptor)
      else Reflect.deleteProperty(target, key)
    }
  }
})

it.each(['element', 'append', 'click', 'remove'] as const)('releases the owned browser blob when %s fails without using native files', async stage => {
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  const failure = new Error(`owned-${stage}-failure`)
  const link = { href: '', download: '', click: jest.fn(), remove: jest.fn() }
  const appendChild = jest.fn()
  const createElement = jest.fn(() => link)
  const createObjectURL = jest.fn(() => 'blob:owned-failed-export')
  const revokeObjectURL = jest.fn()
  if (stage === 'element') createElement.mockImplementation(() => { throw failure })
  if (stage === 'append') appendChild.mockImplementation(() => { throw failure })
  if (stage === 'click') link.click.mockImplementation(() => { throw failure })
  if (stage === 'remove') link.remove.mockImplementation(() => { throw failure })
  jest.useFakeTimers()
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement, body: { appendChild } } })
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    await expect(port.exportJsonFile('{"version":1}')).rejects.toBe(failure)
    jest.advanceTimersByTime(30_000)
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:owned-failed-export')
    if (stage !== 'element') expect(link.remove).toHaveBeenCalledTimes(1)
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  } finally {
    jest.useRealTimers()
    for (const [target, key, descriptor] of [[globalThis, 'document', documentDescriptor], [URL, 'createObjectURL', createDescriptor], [URL, 'revokeObjectURL', revokeDescriptor]] as const) {
      if (descriptor) Object.defineProperty(target, key, descriptor)
      else Reflect.deleteProperty(target, key)
    }
  }
})

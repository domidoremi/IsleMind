import { AbortController as NativeAbortController } from 'abort-controller'
import * as DocumentPicker from 'expo-document-picker'
import * as ImagePicker from 'expo-image-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { Platform } from 'react-native'
import { MAX_IMPORT_TEXT_FILE_BYTES, readBlobImportBase64 } from '@/platform/native/boundedImportFile'
import { buildAnthropicAttachmentPart, buildGoogleAttachmentPart, buildOpenAIChatAttachmentPart, buildOpenAIResponsesAttachmentPart } from '@/modules/providers/providerAttachments'
import { smartCompressImage } from './imageCompression'
import { pickDocument, pickImage, takePhoto } from './attachment'

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn(), launchCameraAsync: jest.fn() }))
jest.mock('./imageCompression', () => ({ smartCompressImage: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(), deleteAsync: jest.fn().mockResolvedValue(undefined), EncodingType: { Base64: 'base64' },
  getInfoAsync: jest.fn().mockResolvedValue({ exists: false }),
}))

const picker = jest.mocked(DocumentPicker.getDocumentAsync)
const readNative = jest.mocked(FileSystem.readAsStringAsync)
const blobUri = 'blob:synthetic-chat-document'
const documentMimeCases = [
  { name: 'README.MD', mimeType: '', expectedType: 'text', expectedMime: 'text/markdown' },
  { name: 'notes.Markdown', mimeType: 'application/octet-stream', expectedType: 'text', expectedMime: 'text/markdown' },
  { name: 'REPORT.PDF', mimeType: '', expectedType: 'pdf', expectedMime: 'application/pdf' },
  { name: 'table.csv', mimeType: '', expectedType: 'text', expectedMime: 'text/csv' },
  { name: 'config.JSON', mimeType: 'application/octet-stream', expectedType: 'text', expectedMime: 'application/json' },
  { name: 'script.js', mimeType: '', expectedType: 'text', expectedMime: 'application/javascript' },
  { name: 'config.xml', mimeType: '', expectedType: 'text', expectedMime: 'application/xml' },
  { name: 'report.pdf', mimeType: 'text/plain', expectedType: 'text', expectedMime: 'text/plain' },
  { name: 'notes.txt', mimeType: 'application/zip', expectedType: 'document', expectedMime: 'application/zip' },
  { name: 'unknown.bin', mimeType: '', expectedType: 'document', expectedMime: 'application/octet-stream' },
  { name: 'README', mimeType: '', expectedType: 'document', expectedMime: 'application/octet-stream' },
  { name: 'notes.txt.bak', mimeType: 'application/octet-stream', expectedType: 'document', expectedMime: 'application/octet-stream' },
] as const

function selectWebFile(file: Pick<File, 'size' | 'arrayBuffer'>) {
  picker.mockResolvedValueOnce({ canceled: false, assets: [{
    uri: blobUri, name: 'example.pdf', size: 1, mimeType: 'application/pdf', lastModified: 1, file: file as File,
  }] })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(FileSystem.getInfoAsync).mockReset().mockResolvedValue({ exists: false, uri: '', isDirectory: false })
  readNative.mockReset().mockRejectedValue(new Error('Legacy file reading is unavailable on Web'))
  jest.mocked(smartCompressImage).mockReset().mockRejectedValue(new Error('Native image compression is unavailable on Web'))
})
afterEach(() => jest.restoreAllMocks())

describe('browser document selection', () => {
  const makeInput = () => Object.assign(new EventTarget(), { files: [] as File[], showPicker: jest.fn(), remove: jest.fn() })
  let inputs: ReturnType<typeof makeInput>[]
  let attached: Set<ReturnType<typeof makeInput>>
  let restoreDocument: () => void
  let restorePlatform: () => void
  let createUrl: jest.SpyInstance
  let revokeUrl: jest.SpyInstance

  beforeEach(() => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    restorePlatform = () => platform.restore()
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
    restoreDocument = () => {
      if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
      else Reflect.deleteProperty(globalThis, 'document')
    }
    inputs = []; attached = new Set()
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      createElement: () => {
        const input = makeInput()
        input.remove.mockImplementation(() => attached.delete(input))
        inputs.push(input)
        return input
      },
      body: { appendChild: (input: ReturnType<typeof makeInput>) => attached.add(input) },
    } })
    createUrl = jest.spyOn(URL, 'createObjectURL')
    revokeUrl = jest.spyOn(URL, 'revokeObjectURL')
    picker.mockReset().mockResolvedValue({ canceled: true, assets: null })
  })

  afterEach(() => {
    restoreDocument(); restorePlatform()
    picker.mockReset()
  })

  function select(input: ReturnType<typeof makeInput>, file: File) {
    input.files = [file]
    input.dispatchEvent(new Event('change'))
  }

  it.each(['cancel', 'abort'] as const)('opens synchronously and releases a %s selection before a successful retry', async outcome => {
    const controller = new AbortController()
    const picking = pickDocument(controller.signal)
    expect(inputs).toHaveLength(1)
    const retired = inputs[0]
    expect(retired.showPicker).toHaveBeenCalledTimes(1)
    expect(retired).toMatchObject({ type: 'file', hidden: true,
      accept: 'image/*,application/pdf,text/*,application/json,application/javascript,application/xml,text/xml,.pdf,.txt,.md,.markdown,.csv,.json,.js,.xml' })
    const removed = jest.spyOn(retired, 'removeEventListener')
    if (outcome === 'cancel') retired.dispatchEvent(new Event('cancel'))
    else controller.abort()
    await expect(picking).resolves.toBeNull()
    expect(attached.size).toBe(0)
    expect(retired.remove).toHaveBeenCalledTimes(1)
    expect(removed.mock.calls.map(([event]) => event)).toEqual(['cancel', 'change'])

    const retry = pickDocument(new AbortController().signal)
    expect(inputs).toHaveLength(2)
    const stale = new File(['stale'], 'old.md', { type: 'text/plain' })
    const staleRead = jest.spyOn(stale, 'arrayBuffer')
    select(retired, stale)
    retired.dispatchEvent(new Event('cancel'))
    expect(attached.size).toBe(1)
    const bytes = Uint8Array.from({ length: 68_003 }, (_, index) => index % 256)
    const file = new File([bytes], 'report.pdf', { type: 'application/pdf' })
    const arrayBuffer = jest.spyOn(file, 'arrayBuffer')
    select(inputs[1], file)
    await expect(retry).resolves.toMatchObject({ type: 'pdf', uri: '', name: file.name, mimeType: file.type,
      size: bytes.length, base64: Buffer.from(bytes).toString('base64') })
    expect(arrayBuffer).toHaveBeenCalledTimes(1)
    expect(staleRead).not.toHaveBeenCalled()
    expect(retired.remove).toHaveBeenCalledTimes(1)
    expect(attached.size).toBe(0)
    expect(picker).not.toHaveBeenCalled()
    expect(readNative).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    expect(createUrl).not.toHaveBeenCalled()
    expect(revokeUrl).not.toHaveBeenCalled()
  })

  it('skips opening an already cancelled chooser', async () => {
    const controller = new NativeAbortController()
    controller.abort()
    await expect(pickDocument(controller.signal as unknown as AbortSignal)).resolves.toBeNull()
    expect(inputs).toHaveLength(0)
    expect(picker).not.toHaveBeenCalled()
  })

  it.each(['', 'application/octet-stream'])('recognizes a selected text file when the browser supplies %s as its MIME', async mimeType => {
    const file = new File(['Notes'], 'notes.txt', { type: mimeType })
    const operation = pickDocument()
    select(inputs[0], file)
    const attachment = await operation
    expect(attachment).toMatchObject({ type: 'text', name: 'notes.txt', mimeType: 'text/plain', base64: 'Tm90ZXM=' })
    expect(buildAnthropicAttachmentPart(attachment!)).toMatchObject({ type: 'document', source: { media_type: 'text/plain', data: 'Tm90ZXM=' } })
    expect(buildGoogleAttachmentPart(attachment!)).toEqual({ inline_data: { mime_type: 'text/plain', data: 'Tm90ZXM=' } })
    expect(buildOpenAIChatAttachmentPart(attachment!)).toEqual({ type: 'file', file: { filename: 'notes.txt', file_data: 'data:text/plain;base64,Tm90ZXM=' } })
    expect(buildOpenAIResponsesAttachmentPart(attachment!)).toEqual({ type: 'input_file', filename: 'notes.txt', file_data: 'data:text/plain;base64,Tm90ZXM=' })
    expect(attached.size).toBe(0)
  })

  it.each(documentMimeCases)('resolves browser $name ($mimeType) without replacing an explicit MIME', async ({ name, mimeType, expectedType, expectedMime }) => {
    const operation = pickDocument()
    select(inputs[0], new File(['Notes'], name, { type: mimeType }))
    await expect(operation).resolves.toMatchObject({ name, type: expectedType, mimeType: expectedMime, size: 5, base64: 'Tm90ZXM=' })
    expect(attached.size).toBe(0)
    expect(readNative).not.toHaveBeenCalled()
  })

  it('stops before Base64 encoding when cancelled during the selected File read', async () => {
    const controller = new NativeAbortController()
    const bytes = deferred<ArrayBuffer>()
    const started = deferred<void>()
    const file = new File(['pdf'], 'report.pdf', { type: 'application/pdf' })
    const read = jest.spyOn(file, 'arrayBuffer').mockImplementation(() => { started.resolve(); return bytes.promise })
    const encode = jest.spyOn(globalThis, 'btoa')
    const picking = pickDocument(controller.signal as unknown as AbortSignal)
    expect(inputs).toHaveLength(1)
    select(inputs[0], file)
    await started.promise
    controller.abort()
    bytes.resolve(Uint8Array.of(1, 2, 3).buffer)
    await expect(picking).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(encode).not.toHaveBeenCalled()
    expect(attached.size).toBe(0)
    expect(createUrl).not.toHaveBeenCalled()
    expect(revokeUrl).not.toHaveBeenCalled()
  })

  it('bounds both declared and actual File bytes and permits a retry after rejection', async () => {
    const declared = new File(['x'], 'oversized.txt', { type: 'text/plain' })
    Object.defineProperty(declared, 'size', { value: MAX_IMPORT_TEXT_FILE_BYTES + 1 })
    const readDeclared = jest.spyOn(declared, 'arrayBuffer')
    const first = pickDocument()
    expect(inputs).toHaveLength(1)
    select(inputs[0], declared)
    await expect(first).rejects.toThrow('error.fileTooLarge')
    expect(readDeclared).not.toHaveBeenCalled()

    const understated = new File(['x'], 'understated.txt', { type: 'text/plain' })
    jest.spyOn(understated, 'arrayBuffer').mockResolvedValue(new ArrayBuffer(MAX_IMPORT_TEXT_FILE_BYTES + 1))
    const second = pickDocument()
    select(inputs[1], understated)
    await expect(second).rejects.toThrow('error.fileTooLarge')
    const retry = pickDocument()
    select(inputs[2], new File(['ok'], 'notes.txt', { type: 'text/plain' }))
    await expect(retry).resolves.toMatchObject({ type: 'text', name: 'notes.txt', size: 2, base64: 'b2s=' })
    expect(attached.size).toBe(0)
    expect(createUrl).not.toHaveBeenCalled()
    expect(revokeUrl).not.toHaveBeenCalled()
  })
})

it.each(['chooser', 'metadata', 'read'] as const)('cancels a native document during %s and still removes its late temporary copy', async stage => {
  const uri = 'file:///cache/cancelled.pdf'
  const controller = new NativeAbortController()
  const selected = { canceled: false as const, assets: [{ uri, name: 'cancelled.pdf', mimeType: 'application/pdf', lastModified: 1 }] }
  const chooser = deferred<typeof selected>()
  const metadata = deferred<Awaited<ReturnType<typeof FileSystem.getInfoAsync>>>()
  const bytes = deferred<string>()
  const started = deferred<void>()
  picker.mockImplementationOnce(() => stage === 'chooser' ? chooser.promise : Promise.resolve(selected))
  const info = jest.mocked(FileSystem.getInfoAsync)
  info.mockImplementationOnce(() => { if (stage === 'metadata') started.resolve(); return metadata.promise })
  readNative.mockImplementationOnce(() => { started.resolve(); return bytes.promise })
  const picking = pickDocument(controller.signal as unknown as AbortSignal)
  if (stage === 'chooser') {
    metadata.resolve({ exists: true, uri, isDirectory: false, modificationTime: 1, size: 4 })
    bytes.resolve('JVBERg==')
    controller.abort()
    chooser.resolve(selected)
  } else if (stage === 'metadata') {
    await started.promise
    controller.abort()
  } else {
    metadata.resolve({ exists: true, uri, isDirectory: false, modificationTime: 1, size: 4 })
    await started.promise
    controller.abort()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    bytes.resolve('JVBERg==')
  }
  await expect(picking).rejects.toMatchObject({ name: 'AbortError' })
  if (stage === 'metadata') {
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
    metadata.resolve({ exists: true, uri, isDirectory: false, modificationTime: 1, size: 4 })
    await metadata.promise
  }
  expect(readNative).toHaveBeenCalledTimes(stage === 'read' ? 1 : 0)
  if (stage === 'chooser') expect(info).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

describe.each([
  { source: 'gallery', select: ImagePicker.launchImageLibraryAsync, pick: pickImage },
  { source: 'camera', select: ImagePicker.launchCameraAsync, pick: takePhoto },
])('Web $source images', ({ select, pick }) => {
  const imageUri = 'blob:chat-image'
  const mimeType = 'image/png'
  const fileName = 'screenshot.png'
  beforeEach(() => { jest.replaceProperty(Platform, 'OS', 'web') })

  function selectImage(file: Pick<File, 'size' | 'arrayBuffer'>) {
    jest.mocked(select).mockResolvedValueOnce({ canceled: false, assets: [{
      uri: imageUri, fileName, mimeType, fileSize: 1, width: 2400, height: 1800, file: file as File,
    }] })
  }

  it('reads original bytes and releases the temporary URL without using the native filesystem', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const bytes = Uint8Array.from({ length: 68_003 }, (_, index) => index % 256)
    selectImage({ size: bytes.length, arrayBuffer: async () => bytes.buffer })
    await expect(pick()).resolves.toMatchObject({
      type: 'image', uri: imageUri, name: fileName, mimeType, size: bytes.length,
      base64: Buffer.from(bytes).toString('base64'),
    })
    expect(readNative).not.toHaveBeenCalled()
    expect(smartCompressImage).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith(imageUri)
  })

  it('rejects oversized files before reading and releases the URL', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const arrayBuffer = jest.fn(async () => new ArrayBuffer(1))
    selectImage({ size: MAX_IMPORT_TEXT_FILE_BYTES + 1, arrayBuffer })
    await expect(pick()).rejects.toThrow('error.fileTooLarge')
    expect(arrayBuffer).not.toHaveBeenCalled()
    expect(smartCompressImage).not.toHaveBeenCalled()
    expect(readNative).not.toHaveBeenCalled()
    expect(revoke).toHaveBeenCalledWith(imageUri)
  })

  it('drains an admitted File read before releasing the URL of a cancelled image', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const encode = jest.spyOn(globalThis, 'btoa')
    const controller = new NativeAbortController()
    const bytes = deferred<ArrayBuffer>()
    const started = deferred<void>()
    const arrayBuffer = jest.fn(() => { started.resolve(); return bytes.promise })
    selectImage({ size: 3, arrayBuffer })
    const picking = pick(controller.signal as unknown as AbortSignal)
    await started.promise

    controller.abort()
    await Promise.resolve()
    expect(revoke).not.toHaveBeenCalled()
    bytes.resolve(Uint8Array.of(1, 2, 3).buffer)

    await expect(picking).rejects.toMatchObject({ name: 'AbortError' })
    expect(arrayBuffer).toHaveBeenCalledTimes(1)
    expect(encode).not.toHaveBeenCalled()
    expect(readNative).not.toHaveBeenCalled()
    expect(smartCompressImage).not.toHaveBeenCalled()
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith(imageUri)
  })

  it('uses the File name and format when picker metadata is missing', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const file = { name: fileName, type: mimeType, size: 4, arrayBuffer: async () => Uint8Array.of(1, 2, 3, 4).buffer }
    jest.mocked(select).mockResolvedValueOnce({ canceled: false, assets: [{
      uri: imageUri, width: 2400, height: 1800, file: file as File,
    }] })
    await expect(pick()).resolves.toMatchObject({ name: fileName, mimeType, size: 4, base64: 'AQIDBA==' })
    expect(revoke).toHaveBeenCalledWith(imageUri)
  })

  it('enforces the actual byte limit when file metadata understates the size', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    selectImage({ size: 1, arrayBuffer: async () => new ArrayBuffer(MAX_IMPORT_TEXT_FILE_BYTES + 1) })
    await expect(pick()).rejects.toThrow('error.fileTooLarge')
    expect(readNative).not.toHaveBeenCalled()
    expect(revoke).toHaveBeenCalledWith(imageUri)
  })

  it('preserves read failures while releasing the temporary URL', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const failure = new Error('Selected file could not be read')
    selectImage({ size: 1, arrayBuffer: async () => { throw failure } })
    await expect(pick()).rejects.toBe(failure)
    expect(revoke).toHaveBeenCalledWith(imageUri)
  })

  it('returns no attachment and reads nothing when selection is cancelled', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    jest.mocked(select).mockResolvedValueOnce({ canceled: true, assets: null })
    await expect(pick()).resolves.toBeNull()
    expect(readNative).not.toHaveBeenCalled()
    expect(smartCompressImage).not.toHaveBeenCalled()
    expect(revoke).not.toHaveBeenCalled()
  })
})

it('uses the Web file bytes and releases its temporary URL without using native reads', async () => {
  const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  const bytes = Uint8Array.from({ length: 68_003 }, (_, index) => index % 256)
  selectWebFile({ size: bytes.length, arrayBuffer: async () => bytes.buffer })
  await expect(pickDocument()).resolves.toMatchObject({
    type: 'pdf', mimeType: 'application/pdf', name: 'example.pdf', size: bytes.length,
    base64: Buffer.from(bytes).toString('base64'),
  })
  expect(readNative).not.toHaveBeenCalled()
  expect(revoke).toHaveBeenCalledWith(blobUri)
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it('rejects oversized Web files before reading and also bounds the bytes returned by a read', async () => {
  const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  const arrayBuffer = jest.fn(async () => new ArrayBuffer(MAX_IMPORT_TEXT_FILE_BYTES + 1))
  selectWebFile({ size: MAX_IMPORT_TEXT_FILE_BYTES + 1, arrayBuffer })
  await expect(pickDocument()).rejects.toThrow('error.fileTooLarge')
  expect(arrayBuffer).not.toHaveBeenCalled()

  selectWebFile({ size: 1, arrayBuffer })
  await expect(pickDocument()).rejects.toThrow('error.fileTooLarge')
  expect(arrayBuffer).toHaveBeenCalledTimes(1)
  expect(revoke).toHaveBeenCalledTimes(2)
  expect(readNative).not.toHaveBeenCalled()
})

it('reads bounded file bytes with a React Native cancellation signal', async () => {
  const controller = new NativeAbortController()
  const file = { size: 3, arrayBuffer: async () => Uint8Array.of(1, 2, 3).buffer }
  await expect(readBlobImportBase64(file, 3, controller.signal as unknown as AbortSignal))
    .resolves.toEqual({ size: 3, base64: 'AQID' })
})

it.each(['before', 'during'] as const)('rejects a blob import cancelled %s reading the bytes', async timing => {
  const controller = new NativeAbortController()
  const arrayBuffer = jest.fn(async () => { controller.abort(); return Uint8Array.of(1, 2, 3).buffer })
  if (timing === 'before') controller.abort()
  await expect(readBlobImportBase64({ size: 3, arrayBuffer }, 3, controller.signal as unknown as AbortSignal))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(arrayBuffer).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1)
})

it('keeps the native cache-file path and removes the temporary copy after reading', async () => {
  const uri = 'file:///synthetic-cache/example.pdf'
  picker.mockResolvedValueOnce({ canceled: false, assets: [{ uri, name: 'example.pdf', mimeType: 'application/pdf', size: 4, lastModified: 1 }] })
  readNative.mockResolvedValueOnce('JVBERg==')

  await expect(pickDocument()).resolves.toMatchObject({ type: 'pdf', base64: 'JVBERg==', size: 4 })
  expect(readNative).toHaveBeenCalledWith(uri, { encoding: 'base64' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it.each([undefined, '', 'application/octet-stream'])('recognizes native text attachments with %s MIME instead of omitting their protocol part', async mimeType => {
  const uri = 'file:///cache/notes.txt'
  picker.mockResolvedValueOnce({ canceled: false, assets: [{ uri, name: 'notes.txt', mimeType, size: 5, lastModified: 1 }] })
  readNative.mockResolvedValueOnce('Tm90ZXM=')
  const attachment = await pickDocument()
  expect(attachment).toMatchObject({ type: 'text', name: 'notes.txt', mimeType: 'text/plain', base64: 'Tm90ZXM=' })
  expect(buildAnthropicAttachmentPart(attachment!)).toMatchObject({ type: 'document', source: { media_type: 'text/plain', data: 'Tm90ZXM=' } })
  expect(buildGoogleAttachmentPart(attachment!)).toEqual({ inline_data: { mime_type: 'text/plain', data: 'Tm90ZXM=' } })
  expect(buildOpenAIChatAttachmentPart(attachment!)).toEqual({ type: 'file', file: { filename: 'notes.txt', file_data: 'data:text/plain;base64,Tm90ZXM=' } })
  expect(buildOpenAIResponsesAttachmentPart(attachment!)).toEqual({ type: 'input_file', filename: 'notes.txt', file_data: 'data:text/plain;base64,Tm90ZXM=' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it.each(documentMimeCases)('resolves native $name ($mimeType) without replacing an explicit MIME', async ({ name, mimeType, expectedType, expectedMime }) => {
  const uri = `file:///cache/${name}`
  picker.mockResolvedValueOnce({ canceled: false, assets: [{ uri, name, mimeType, size: 5, lastModified: 1 }] })
  readNative.mockResolvedValueOnce('Tm90ZXM=')
  await expect(pickDocument()).resolves.toMatchObject({ name, type: expectedType, mimeType: expectedMime, size: 5, base64: 'Tm90ZXM=' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it.each([0, 1, 2, 3, 4, 5, 6])('records the actual native payload size for %i bytes', async size => {
  const uri = 'file:///cache/document.bin'
  const base64 = Buffer.alloc(size).toString('base64')
  picker.mockResolvedValueOnce({ canceled: false, assets: [{ uri, name: 'document.bin', size: 1, lastModified: 1 }] })
  readNative.mockResolvedValueOnce(base64)

  await expect(pickDocument()).resolves.toMatchObject({ size, base64 })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it.each([undefined, 0, 1, 99])('uses the read byte count when native metadata reports %s', async size => {
  const uri = 'file:///cache/example.pdf'
  picker.mockResolvedValueOnce({ canceled: false, assets: [{ uri, name: 'example.pdf', size, lastModified: 1 }] })
  readNative.mockResolvedValueOnce('JVBERg==')

  await expect(pickDocument()).resolves.toMatchObject({ size: 4, base64: 'JVBERg==' })
})

it('enforces the actual native byte limit, cleans rejected imports and permits a retry', async () => {
  const uri = 'file:///cache/example.pdf'
  const selection = { canceled: false as const, assets: [{ uri, name: 'example.pdf', size: 1, lastModified: 1 }] }
  picker.mockResolvedValueOnce(selection).mockResolvedValueOnce(selection).mockResolvedValueOnce(selection)
  readNative.mockResolvedValueOnce(Buffer.alloc(MAX_IMPORT_TEXT_FILE_BYTES).toString('base64'))
    .mockResolvedValueOnce(Buffer.alloc(MAX_IMPORT_TEXT_FILE_BYTES + 1).toString('base64'))
    .mockResolvedValueOnce('JVBERg==')

  const atLimit = await pickDocument()
  expect(atLimit?.size).toBe(MAX_IMPORT_TEXT_FILE_BYTES)
  const oversizedResult = await pickDocument().then(() => 'accepted', error => error.message)
  expect(oversizedResult).toBe('error.fileTooLarge')
  await expect(pickDocument()).resolves.toMatchObject({ size: 4, base64: 'JVBERg==' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(3)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('rejects oversized native metadata without reading and still removes the temporary copy', async () => {
  const uri = 'file:///cache/oversized.pdf'
  picker.mockResolvedValueOnce({ canceled: false, assets: [{ uri, name: 'oversized.pdf', size: MAX_IMPORT_TEXT_FILE_BYTES + 1, lastModified: 1 }] })

  await expect(pickDocument()).rejects.toThrow('error.fileTooLarge')
  expect(readNative).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

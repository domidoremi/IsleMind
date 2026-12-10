import { AbortController as NativeAbortController } from 'abort-controller'
import * as DocumentPicker from 'expo-document-picker'
import * as ImagePicker from 'expo-image-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { MAX_IMPORT_TEXT_FILE_BYTES, readBlobImportBase64 } from '@/platform/native/boundedImportFile'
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

function selectWebFile(file: Pick<File, 'size' | 'arrayBuffer'>) {
  picker.mockResolvedValueOnce({ canceled: false, assets: [{
    uri: blobUri, name: 'example.pdf', size: 1, mimeType: 'application/pdf', lastModified: 1, file: file as File,
  }] })
}

beforeEach(() => {
  jest.clearAllMocks()
  readNative.mockReset().mockRejectedValue(new Error('Legacy file reading is unavailable on Web'))
  jest.mocked(smartCompressImage).mockReset().mockRejectedValue(new Error('Native image compression is unavailable on Web'))
})
afterEach(() => jest.restoreAllMocks())

describe.each([
  { source: 'gallery', select: ImagePicker.launchImageLibraryAsync, pick: pickImage },
  { source: 'camera', select: ImagePicker.launchCameraAsync, pick: takePhoto },
])('Web $source images', ({ select, pick }) => {
  const imageUri = 'blob:chat-image'
  const mimeType = 'image/png'
  const fileName = 'screenshot.png'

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

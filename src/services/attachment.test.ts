import { AbortController as NativeAbortController } from 'abort-controller'
import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { MAX_IMPORT_TEXT_FILE_BYTES, readBlobImportBase64 } from '@/platform/native/boundedImportFile'
import { pickDocument } from './attachment'

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
jest.mock('expo-image-picker', () => ({}))
jest.mock('./imageCompression', () => ({}))
jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(), deleteAsync: jest.fn().mockResolvedValue(undefined), EncodingType: { Base64: 'base64' },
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
})
afterEach(() => jest.restoreAllMocks())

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

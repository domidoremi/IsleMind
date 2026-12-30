import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { Platform } from 'react-native'
import { DOCUMENT_BODY_LIMIT, DOCUMENT_TEXT_IMPORT_BYTE_LIMIT } from '@/modules/documents'
import { pickBrowserFile } from '@/platform/native/browserFilePicker'
import { pickDocumentTextFile } from './documentTextImport'

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
jest.mock('expo-file-system', () => ({
  File: class {
    size = 20
    constructor(readonly uri: string) {}
    bytes() { return mockReadBytes(this.uri) }
  },
}))
jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/', documentDirectory: 'file:///documents/',
  getInfoAsync: jest.fn(), deleteAsync: jest.fn(),
}))
jest.mock('@/platform/native/browserFilePicker', () => ({ pickBrowserFile: jest.fn() }))

const mockReadBytes = jest.fn<Promise<Uint8Array>, [string]>()
const uri = 'file:///cache/picker/note.md'
const body = '  # 文档\r\n\r\nRésumé 🏝️  \n'
const encode = (text: string) => new TextEncoder().encode(text)
function options(signal = new AbortController().signal) { return { signal, untitledTitle: 'Untitled' } }
function asset(name = 'note.md', size: number | undefined = 20, assetUri = uri) {
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({ canceled: false, assets: [{ name, uri: assetUri, size, lastModified: 0 }] })
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  jest.resetAllMocks()
  asset()
  mockReadBytes.mockResolvedValue(encode(body))
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({ exists: false, uri, isDirectory: false })
  jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined)
})
afterEach(() => jest.restoreAllMocks())

it.each(['android', 'ios'] as const)('reads one explicitly chosen %s file and removes only its cached copy', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  await expect(pickDocumentTextFile(options())).resolves.toEqual({ title: 'note', body })
  expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledWith({ type: ['text/*', 'application/octet-stream'], copyToCacheDirectory: true, multiple: false })
  expect(mockReadBytes).toHaveBeenCalledWith(uri)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('starts the browser picker directly in the calling gesture and reads the File without native filesystem access', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const file = new File(['\uFEFF' + body], 'Web.MARKDOWN')
  const read = jest.spyOn(file, 'arrayBuffer')
  jest.mocked(pickBrowserFile).mockResolvedValue(file)
  const request = options()
  const pending = pickDocumentTextFile(request)
  expect(pickBrowserFile).toHaveBeenCalledWith(expect.arrayContaining(['.md', '.markdown', '.txt']), request.signal)
  await expect(pending).resolves.toEqual({ title: 'Web', body })
  expect(read).toHaveBeenCalledTimes(1)
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
})

function selectBytes(source: 'android' | 'web' | 'content', bytes: Uint8Array<ArrayBuffer>) {
  if (source === 'web') {
    jest.replaceProperty(Platform, 'OS', 'web')
    jest.mocked(pickBrowserFile).mockResolvedValue(new File([bytes], 'note.txt'))
  } else if (source === 'content') {
    asset('note.txt', bytes.byteLength, 'content://user/note.txt')
    mockReadBytes.mockRejectedValue(new Error('Use content reader'))
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Object.assign(new Response(), { arrayBuffer: async () => bytes.buffer }))
  } else {
    asset('note.txt', bytes.byteLength)
    mockReadBytes.mockResolvedValue(bytes)
  }
}

it.each(['android', 'web', 'content'] as const)('rejects malformed UTF-8 from %s instead of saving replacement characters', async source => {
  selectBytes(source, new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])) // 中文 in a GBK text file
  await expect(pickDocumentTextFile(options())).rejects.toMatchObject({ reason: 'read-failed' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(source === 'android' ? 1 : 0)
})

it.each(['android', 'web', 'content'] as const)('preserves a literal replacement character and removes only one initial BOM from %s', async source => {
  selectBytes(source, encode('\uFEFF\uFEFF\uFFFD' + body))
  await expect(pickDocumentTextFile(options())).resolves.toEqual({ title: 'note', body: '\uFEFF\uFFFD' + body })
})

it('does not retry a content URI after a successful read with a truncated final character', async () => {
  asset('note.txt', 3, 'content://user/note.txt')
  mockReadBytes.mockResolvedValue(new Uint8Array([0x61, 0xe6, 0x96]))
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
  await expect(pickDocumentTextFile(options())).rejects.toMatchObject({ reason: 'read-failed' })
  expect(fetch).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it('does not fall back to fetching a content URI without a known size', async () => {
  asset('note.txt', -1, 'content://user/note.txt')
  mockReadBytes.mockRejectedValue(new Error('Use content reader'))
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
  await expect(pickDocumentTextFile(options())).rejects.toMatchObject({ reason: 'read-failed' })
  expect(fetch).not.toHaveBeenCalled()
})

it('checks the Web file size before reading any bytes', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const file = new File([new Uint8Array(DOCUMENT_TEXT_IMPORT_BYTE_LIMIT + 1)], 'note.txt')
  const read = jest.spyOn(file, 'arrayBuffer')
  jest.mocked(pickBrowserFile).mockResolvedValue(file)
  await expect(pickDocumentTextFile(options())).rejects.toMatchObject({ reason: 'too-large' })
  expect(read).not.toHaveBeenCalled()
})

it.each(['web', 'android'] as const)('returns no draft when the %s chooser is cancelled', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  jest.mocked(pickBrowserFile).mockResolvedValue(undefined)
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({ canceled: true, assets: null })
  await expect(pickDocumentTextFile(options())).resolves.toBeUndefined()
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it.each(['unsupported', 'declared-size', 'actual-size', 'body-size', 'binary', 'read'] as const)('does not return a draft after %s rejection and cleans its cached copy', async failure => {
  if (failure === 'unsupported') asset('note.pdf')
  if (failure === 'declared-size') asset('note.md', DOCUMENT_TEXT_IMPORT_BYTE_LIMIT + 1)
  if (failure === 'actual-size') mockReadBytes.mockResolvedValue(new Uint8Array(DOCUMENT_TEXT_IMPORT_BYTE_LIMIT + 1))
  if (failure === 'body-size') mockReadBytes.mockResolvedValue(encode('x'.repeat(DOCUMENT_BODY_LIMIT + 1)))
  if (failure === 'binary') mockReadBytes.mockResolvedValue(encode('a\0b'))
  if (failure === 'read') mockReadBytes.mockRejectedValue(new Error('Synthetic read failure'))
  await expect(pickDocumentTextFile(options())).rejects.toMatchObject({ reason:
    failure === 'unsupported' ? 'unsupported-type' : failure.endsWith('size') ? 'too-large' : 'read-failed' })
  expect(mockReadBytes).toHaveBeenCalledTimes(failure === 'unsupported' || failure === 'declared-size' ? 0 : 1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it.each(['file:///documents/note.md', 'content://user/note.md'])('never deletes the user source URI %s', async assetUri => {
  asset('note.md', 20, assetUri)
  await expect(pickDocumentTextFile(options())).resolves.toEqual({ title: 'note', body })
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it('rejects pre-cancellation before opening any chooser', async () => {
  const controller = new AbortController(), reason = new Error('Cancelled')
  controller.abort(reason)
  await expect(pickDocumentTextFile(options(controller.signal))).rejects.toBe(reason)
  expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
})

it('cleans a file selected after cancellation without reading it', async () => {
  const chosen = deferred<DocumentPicker.DocumentPickerResult>()
  jest.mocked(DocumentPicker.getDocumentAsync).mockReturnValue(chosen.promise)
  const controller = new AbortController(), reason = new Error('Cancelled')
  const pending = pickDocumentTextFile(options(controller.signal))
  controller.abort(reason)
  chosen.resolve({ canceled: false, assets: [{ name: 'note.md', uri, size: 20, lastModified: 0 }] })
  await expect(pending).rejects.toBe(reason)
  expect(mockReadBytes).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('waits for an in-flight native content read to settle before removing the copy on cancellation', async () => {
  const content = deferred<Uint8Array>(), started = deferred<void>()
  mockReadBytes.mockImplementation(() => { started.resolve(); return content.promise })
  const controller = new AbortController(), reason = new Error('Cancelled')
  const pending = pickDocumentTextFile(options(controller.signal))
  await started.promise
  controller.abort(reason)
  await Promise.resolve()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  content.resolve(encode(body))
  await expect(pending).rejects.toBe(reason)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('maps chooser failures to a readable import error without filesystem work', async () => {
  jest.mocked(DocumentPicker.getDocumentAsync).mockRejectedValue(new Error('Synthetic picker failure'))
  await expect(pickDocumentTextFile(options())).rejects.toMatchObject({ reason: 'read-failed' })
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

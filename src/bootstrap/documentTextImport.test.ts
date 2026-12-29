import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { Platform } from 'react-native'
import { DOCUMENT_BODY_LIMIT, DOCUMENT_TEXT_IMPORT_BYTE_LIMIT } from '@/modules/documents'
import { pickBrowserFile } from '@/platform/native/browserFilePicker'
import { pickDocumentTextFile } from './documentTextImport'

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/', documentDirectory: 'file:///documents/',
  readAsStringAsync: jest.fn(), getInfoAsync: jest.fn(), deleteAsync: jest.fn(), EncodingType: { UTF8: 'utf8' },
}))
jest.mock('@/platform/native/browserFilePicker', () => ({ pickBrowserFile: jest.fn() }))

const uri = 'file:///cache/picker/note.md'
const body = '  # 文档\r\n\r\nRésumé 🏝️  \n'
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
  jest.mocked(FileSystem.readAsStringAsync).mockResolvedValue(body)
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({ exists: false, uri, isDirectory: false })
  jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined)
})
afterEach(() => jest.restoreAllMocks())

it.each(['android', 'ios'] as const)('reads one explicitly chosen %s file and removes only its cached copy', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  await expect(pickDocumentTextFile(options())).resolves.toEqual({ title: 'note', body })
  expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledWith({ type: ['text/*', 'application/octet-stream'], copyToCacheDirectory: true, multiple: false })
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(uri, { encoding: 'utf8' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('starts the browser picker directly in the calling gesture and reads the File without native filesystem access', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const text = jest.fn().mockResolvedValue('\uFEFF' + body)
  const file = { name: 'Web.MARKDOWN', size: 100, text } as unknown as File
  jest.mocked(pickBrowserFile).mockResolvedValue(file)
  const request = options()
  const pending = pickDocumentTextFile(request)
  expect(pickBrowserFile).toHaveBeenCalledWith(expect.arrayContaining(['.md', '.markdown', '.txt']), request.signal)
  await expect(pending).resolves.toEqual({ title: 'Web', body })
  expect(text).toHaveBeenCalledTimes(1)
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled()
})

it.each(['web', 'android'] as const)('returns no draft when the %s chooser is cancelled', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  jest.mocked(pickBrowserFile).mockResolvedValue(undefined)
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({ canceled: true, assets: null })
  await expect(pickDocumentTextFile(options())).resolves.toBeUndefined()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it.each(['unsupported', 'declared-size', 'actual-size', 'body-size', 'binary', 'read'] as const)('does not return a draft after %s rejection and cleans its cached copy', async failure => {
  if (failure === 'unsupported') asset('note.pdf')
  if (failure === 'declared-size') asset('note.md', DOCUMENT_TEXT_IMPORT_BYTE_LIMIT + 1)
  if (failure === 'actual-size') jest.mocked(FileSystem.readAsStringAsync).mockResolvedValue('x'.repeat(DOCUMENT_TEXT_IMPORT_BYTE_LIMIT + 1))
  if (failure === 'body-size') jest.mocked(FileSystem.readAsStringAsync).mockResolvedValue('x'.repeat(DOCUMENT_BODY_LIMIT + 1))
  if (failure === 'binary') jest.mocked(FileSystem.readAsStringAsync).mockResolvedValue('a\0b')
  if (failure === 'read') jest.mocked(FileSystem.readAsStringAsync).mockRejectedValue(new Error('Synthetic read failure'))
  await expect(pickDocumentTextFile(options())).rejects.toMatchObject({ reason:
    failure === 'unsupported' ? 'unsupported-type' : failure.endsWith('size') ? 'too-large' : 'read-failed' })
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledTimes(failure === 'unsupported' || failure === 'declared-size' ? 0 : 1)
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
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('waits for an in-flight native content read to settle before removing the copy on cancellation', async () => {
  const content = deferred<string>(), started = deferred<void>()
  jest.mocked(FileSystem.readAsStringAsync).mockImplementation(() => { started.resolve(); return content.promise })
  const controller = new AbortController(), reason = new Error('Cancelled')
  const pending = pickDocumentTextFile(options(controller.signal))
  await started.promise
  controller.abort(reason)
  await Promise.resolve()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  content.resolve(body)
  await expect(pending).rejects.toBe(reason)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('maps chooser failures to a readable import error without filesystem work', async () => {
  jest.mocked(DocumentPicker.getDocumentAsync).mockRejectedValue(new Error('Synthetic picker failure'))
  await expect(pickDocumentTextFile(options())).rejects.toMatchObject({ reason: 'read-failed' })
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

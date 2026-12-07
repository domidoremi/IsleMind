import * as FileSystem from 'expo-file-system/legacy'
import { readUtf8ImportFile } from './boundedImportFile'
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
  jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('Native reader cannot open this content URI'))
  jest.mocked(readContentUriUtf8).mockResolvedValueOnce('中文')
  await expect(readUtf8ImportFile(uri, { size: 1, limitBytes: 6 })).resolves.toBe('中文')
  expect(readContentUriUtf8).toHaveBeenCalledWith(uri)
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

it('rejects oversized metadata before either reader runs', async () => {
  await expect(readUtf8ImportFile(uri, { size: 9, limitBytes: 8 })).rejects.toThrow('error.fileTooLarge')
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(readContentUriUtf8).not.toHaveBeenCalled()
})

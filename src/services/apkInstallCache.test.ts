import * as FileSystem from 'expo-file-system/legacy'
import { clearStagedApkDownloads, discardDownloadedApk, markDownloadedApkForCleanup } from './apkInstallCache'

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  EncodingType: { UTF8: 'utf8' },
  getInfoAsync: jest.fn(),
  writeAsStringAsync: jest.fn(),
  readDirectoryAsync: jest.fn(),
  readAsStringAsync: jest.fn(),
  deleteAsync: jest.fn(),
}))

const getInfo = jest.mocked(FileSystem.getInfoAsync)
const writeMarker = jest.mocked(FileSystem.writeAsStringAsync)
const readDirectory = jest.mocked(FileSystem.readDirectoryAsync)
const readMarker = jest.mocked(FileSystem.readAsStringAsync)
const removeFile = jest.mocked(FileSystem.deleteAsync)
const firstName = 'islemind-apk-cleanup-first.txt'
const secondName = 'islemind-apk-cleanup-second.txt'
const firstMarker = `file:///cache/${firstName}`
const secondMarker = `file:///cache/${secondName}`
const firstApk = 'file:///cache/first.apk'
const secondApk = 'file:///cache/second.apk'
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

beforeEach(() => {
  getInfo.mockReset().mockImplementation(async uri => ({ exists: false, uri, isDirectory: false }))
  writeMarker.mockReset().mockResolvedValue(undefined)
  readDirectory.mockReset().mockResolvedValue([firstName, secondName])
  readMarker.mockReset().mockImplementation(async (uri) => uri === firstMarker ? firstApk : secondApk)
  removeFile.mockReset().mockResolvedValue(undefined)
})

it('removes the matching cleanup marker after discarding a prepared download', async () => {
  await markDownloadedApkForCleanup(firstApk)
  const [marker, uri] = writeMarker.mock.calls[0]
  readMarker.mockResolvedValueOnce(uri)
  await discardDownloadedApk(firstApk)
  expect(readMarker).toHaveBeenCalledWith(marker, { encoding: 'utf8' })
  expect(removeFile.mock.calls.map(([file]) => file)).toEqual([firstApk, marker])
})

it('leaves a cleanup marker for another download untouched', async () => {
  readMarker.mockResolvedValueOnce(secondApk)
  await discardDownloadedApk(firstApk)
  expect(removeFile.mock.calls.map(([file]) => file)).toEqual([firstApk])
  expect(writeMarker).not.toHaveBeenCalled()
})

it('registers a failed partial download removal for retry on startup', async () => {
  removeFile.mockRejectedValueOnce(new Error('Download still closing'))
  await discardDownloadedApk(firstApk)
  expect(writeMarker).toHaveBeenCalledWith(expect.any(String), firstApk, { encoding: 'utf8' })
  const [marker, uri] = writeMarker.mock.calls[0]
  readDirectory.mockResolvedValueOnce([marker.slice('file:///cache/'.length)])
  readMarker.mockResolvedValueOnce(uri)
  await expect(clearStagedApkDownloads()).resolves.toBe(1)
  expect(removeFile.mock.calls.map(([file]) => file)).toEqual([firstApk, firstApk, marker])
})

it('keeps an existing cleanup record intact when the APK cannot be discarded', async () => {
  removeFile.mockRejectedValueOnce(new Error('File busy'))
  getInfo.mockResolvedValueOnce({ exists: true, uri: firstMarker, isDirectory: false, size: 16, modificationTime: 0 })
  await discardDownloadedApk(firstApk)
  expect(writeMarker).not.toHaveBeenCalled()
  expect(removeFile.mock.calls.map(([file]) => file)).toEqual([firstApk])
})

it('does not mask cancellation if the cleanup marker is unavailable', async () => {
  readMarker.mockRejectedValueOnce(new Error('No marker'))
  await expect(discardDownloadedApk(firstApk)).resolves.toBeUndefined()
  expect(removeFile.mock.calls.map(([file]) => file)).toEqual([firstApk])
})

it('preserves a prepared APK that finishes while startup cache cleanup lists old entries', async () => {
  let resolveListing!: (files: string[]) => void
  const entered = deferred<void>()
  readDirectory.mockImplementationOnce(() => {
    entered.resolve()
    return new Promise(resolve => { resolveListing = resolve })
  })
  const cleaning = clearStagedApkDownloads({ preserveActive: true })
  await entered.promise
  await markDownloadedApkForCleanup(secondApk)
  resolveListing([firstName, secondName])
  await expect(cleaning).resolves.toBe(1)
  expect(removeFile.mock.calls.map(([file]) => file)).toEqual([firstApk, firstMarker])
  expect(readMarker).toHaveBeenCalledWith(secondMarker, { encoding: 'utf8' })
  await expect(clearStagedApkDownloads()).resolves.toBe(2)
  expect(removeFile.mock.calls.slice(-4).map(([file]) => file)).toEqual([firstApk, firstMarker, secondApk, secondMarker])
})

it('cleans each staged APK and its marker and reports completed removals', async () => {
  await expect(clearStagedApkDownloads()).resolves.toBe(2)
  expect(removeFile.mock.calls).toEqual([firstApk, firstMarker, secondApk, secondMarker]
    .map((uri) => [uri, { idempotent: true }]))
})

it('continues past an unreadable marker and retains it for a later cleanup pass', async () => {
  readMarker.mockRejectedValueOnce(new Error('Marker temporarily unavailable'))
  await expect(clearStagedApkDownloads()).resolves.toBe(1)
  expect(removeFile.mock.calls.map(([uri]) => uri)).toEqual([secondApk, secondMarker])

  readDirectory.mockResolvedValueOnce([firstName])
  await expect(clearStagedApkDownloads()).resolves.toBe(1)
  expect(removeFile.mock.calls.slice(-2).map(([uri]) => uri)).toEqual([firstApk, firstMarker])
})

it('retries a failed APK removal without counting it or dropping its cleanup marker', async () => {
  removeFile.mockRejectedValueOnce(new Error('APK temporarily unavailable'))
  await expect(clearStagedApkDownloads()).resolves.toBe(1)
  expect(removeFile.mock.calls.map(([uri]) => uri)).toEqual([firstApk, secondApk, secondMarker])

  readDirectory.mockResolvedValueOnce([firstName])
  await expect(clearStagedApkDownloads()).resolves.toBe(1)
  expect(removeFile.mock.calls.slice(-2).map(([uri]) => uri)).toEqual([firstApk, firstMarker])
})

it('continues cleaning later entries when a processed marker cannot be removed', async () => {
  removeFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Marker temporarily unavailable'))
  await expect(clearStagedApkDownloads()).resolves.toBe(2)
  expect(removeFile.mock.calls.map(([uri]) => uri)).toEqual([firstApk, firstMarker, secondApk, secondMarker])
})

it('removes an obsolete marker without deleting a non-APK cache file', async () => {
  readMarker.mockResolvedValueOnce('file:///cache/version.txt')
  await expect(clearStagedApkDownloads()).resolves.toBe(1)
  expect(removeFile.mock.calls.map(([uri]) => uri)).toEqual([firstMarker, secondApk, secondMarker])
})

it('leaves staged files untouched when the cache directory cannot be listed', async () => {
  readDirectory.mockRejectedValueOnce(new Error('Cache temporarily unavailable'))
  await expect(clearStagedApkDownloads()).resolves.toBe(0)
  expect(readMarker).not.toHaveBeenCalled()
  expect(removeFile).not.toHaveBeenCalled()
})

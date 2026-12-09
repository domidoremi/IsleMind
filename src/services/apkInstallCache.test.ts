import * as FileSystem from 'expo-file-system/legacy'
import { clearStagedApkDownloads } from './apkInstallCache'

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  EncodingType: { UTF8: 'utf8' },
  readDirectoryAsync: jest.fn(),
  readAsStringAsync: jest.fn(),
  deleteAsync: jest.fn(),
}))

const readDirectory = jest.mocked(FileSystem.readDirectoryAsync)
const readMarker = jest.mocked(FileSystem.readAsStringAsync)
const removeFile = jest.mocked(FileSystem.deleteAsync)
const firstName = 'islemind-apk-cleanup-first.txt'
const secondName = 'islemind-apk-cleanup-second.txt'
const firstMarker = `file:///cache/${firstName}`
const secondMarker = `file:///cache/${secondName}`
const firstApk = 'file:///cache/first.apk'
const secondApk = 'file:///cache/second.apk'

beforeEach(() => {
  readDirectory.mockReset().mockResolvedValue([firstName, secondName])
  readMarker.mockReset().mockImplementation(async (uri) => uri === firstMarker ? firstApk : secondApk)
  removeFile.mockReset().mockResolvedValue(undefined)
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

import { randomUUID } from 'expo-crypto'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'
import { shareDocumentMarkdown } from './documentMarkdownShare'

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }))
jest.mock('expo-crypto', () => ({ randomUUID: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/', documentDirectory: 'file:///documents/',
  makeDirectoryAsync: jest.fn(), writeAsStringAsync: jest.fn(), deleteAsync: jest.fn(), EncodingType: { UTF8: 'utf8' },
}))
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(), shareAsync: jest.fn() }))

const firstId = '00000000-0000-4000-8000-000000000001'
const secondId = '00000000-0000-4000-8000-000000000002'
const directory = `file:///cache/document-markdown-${firstId}/`
const filename = '新稿-共有.md'
const uri = directory + encodeURIComponent(filename)
const body = '  # 修訂案\r\n\r\n**résumé** 🏝️  \r\n後記\n'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(randomUUID).mockReturnValueOnce(firstId).mockReturnValueOnce(secondId)
  jest.mocked(Sharing.isAvailableAsync).mockResolvedValue(true)
  jest.mocked(Sharing.shareAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.makeDirectoryAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.writeAsStringAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined)
})
afterEach(() => jest.restoreAllMocks())

it.each(['android', 'ios'] as const)('hands the exact UTF-8 body to %s without claiming a save or deleting the shared file', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  await expect(shareDocumentMarkdown(body, filename)).resolves.toBeUndefined()
  expect(jest.mocked(FileSystem.makeDirectoryAsync).mock.calls).toEqual([[directory]])
  expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(uri, body, { encoding: 'utf8' })
  expect(Sharing.shareAsync).toHaveBeenCalledWith(uri, { mimeType: 'text/markdown', dialogTitle: filename, UTI: 'net.daringfireball.markdown' })
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it('isolates repeated exports with the same suggested file name', async () => {
  await Promise.all([shareDocumentMarkdown(body, filename), shareDocumentMarkdown('A different body', filename)])
  const writes = jest.mocked(FileSystem.writeAsStringAsync).mock.calls
  expect(writes.map(([file]) => file)).toEqual([uri, `file:///cache/document-markdown-${secondId}/` + encodeURIComponent(filename)])
  expect(writes.map(([, text]) => text)).toEqual([body, 'A different body'])
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it.each(['web', 'no-cache', 'unavailable'] as const)('does not write a file when sharing is %s', async condition => {
  if (condition === 'web') jest.replaceProperty(Platform, 'OS', 'web')
  if (condition === 'no-cache') jest.replaceProperty(FileSystem, 'cacheDirectory', null)
  if (condition === 'unavailable') jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(false)
  await expect(shareDocumentMarkdown(body, filename)).rejects.toThrow(/unavailable/)
  expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it.each(['', '.md', 'report.txt', 'sub/report.md', 'sub\\report.md', 'report?.md', 'report\n.md', ' report.md'])('rejects an invalid output basename %j before accessing files', async name => {
  await expect(shareDocumentMarkdown(body, name)).rejects.toThrow(TypeError)
  expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
  expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
})

it.each(['availability', 'directory', 'write', 'share'] as const)('preserves the %s failure and permits a fresh export', async stage => {
  const failure = new Error('Synthetic export failure')
  if (stage === 'availability') jest.mocked(Sharing.isAvailableAsync).mockRejectedValueOnce(failure)
  if (stage === 'directory') jest.mocked(FileSystem.makeDirectoryAsync).mockRejectedValueOnce(failure)
  if (stage === 'write') jest.mocked(FileSystem.writeAsStringAsync).mockRejectedValueOnce(failure)
  if (stage === 'share') jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(failure)
  await expect(shareDocumentMarkdown(body, filename)).rejects.toBe(failure)
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(stage === 'write' ? 1 : 0)
  if (stage === 'write') expect(FileSystem.deleteAsync).toHaveBeenCalledWith(directory, { idempotent: true })
  const nextId = stage === 'availability' ? firstId : secondId
  await expect(shareDocumentMarkdown('Retry body', filename)).resolves.toBeUndefined()
  expect(Sharing.shareAsync).toHaveBeenLastCalledWith(`file:///cache/document-markdown-${nextId}/` + encodeURIComponent(filename), expect.any(Object))
})

it('does not replace a write failure with a cleanup failure', async () => {
  const failure = new Error('Write failed')
  jest.mocked(FileSystem.writeAsStringAsync).mockRejectedValueOnce(failure)
  jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(new Error('Cleanup failed'))
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  await expect(shareDocumentMarkdown(body, filename)).rejects.toBe(failure)
  expect(warning).toHaveBeenCalledWith('Failed to remove a temporary Markdown export.')
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
})

it('rejects a cancelled request before native work starts', async () => {
  const controller = new AbortController(), reason = new Error('Cancelled')
  controller.abort(reason)
  await expect(shareDocumentMarkdown(body, filename, { signal: controller.signal })).rejects.toBe(reason)
  expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
  expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
})

it.each(['availability', 'directory', 'write', 'share'] as const)('settles native %s before cancellation cleanup and blocks later handoff', async stage => {
  const controller = new AbortController(), reason = new Error('Cancelled')
  const started = deferred<void>(), gate = deferred<void>()
  const pause = async () => { started.resolve(); await gate.promise }
  if (stage === 'availability') jest.mocked(Sharing.isAvailableAsync).mockImplementationOnce(async () => { await pause(); return true })
  if (stage === 'directory') jest.mocked(FileSystem.makeDirectoryAsync).mockImplementationOnce(pause)
  if (stage === 'write') jest.mocked(FileSystem.writeAsStringAsync).mockImplementationOnce(pause)
  if (stage === 'share') jest.mocked(Sharing.shareAsync).mockImplementationOnce(pause)
  const request = shareDocumentMarkdown(body, filename, { signal: controller.signal })
  const rejected = expect(request).rejects.toBe(reason)
  await started.promise
  controller.abort(reason)
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).toHaveBeenCalledTimes(stage === 'share' ? 1 : 0)
  gate.resolve()
  await rejected
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(stage === 'directory' || stage === 'write' ? 1 : 0)
  if (stage === 'directory' || stage === 'write') expect(FileSystem.deleteAsync).toHaveBeenCalledWith(directory, { idempotent: true })
  expect(Sharing.shareAsync).toHaveBeenCalledTimes(stage === 'share' ? 1 : 0)
})

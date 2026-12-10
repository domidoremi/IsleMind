import { Buffer } from 'node:buffer'
import * as FileSystem from 'expo-file-system/legacy'
import { getRuntimeLogPath, readRuntimeLogText } from './runtimeLog'

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///documents/',
  EncodingType: { UTF8: 'utf8' },
  getInfoAsync: jest.fn(),
  readAsStringAsync: jest.fn(),
}))

const maxBytes = 4096

beforeEach(() => {
  jest.mocked(FileSystem.getInfoAsync).mockReset()
  jest.mocked(FileSystem.readAsStringAsync).mockReset()
})

function jsonLine(size: number): string {
  const overhead = Buffer.byteLength(`${JSON.stringify({ note: '' })}\n`)
  return `${JSON.stringify({ note: 'x'.repeat(size - overhead) })}\n`
}

function setLogFile(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8')
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
    exists: true, uri: getRuntimeLogPath(), size: bytes.length, isDirectory: false, modificationTime: 0,
  })
  jest.mocked(FileSystem.readAsStringAsync).mockImplementation(async (_uri, options) => {
    const position = options?.position ?? 0
    return bytes.subarray(position, position + (options?.length ?? bytes.length)).toString('utf8')
  })
  return bytes
}

it.each(['\n', jsonLine(75)])('retains the complete final line at the tail boundary after %j', async prefix => {
  const latest = jsonLine(maxBytes)
  setLogFile(prefix + latest)

  const text = await readRuntimeLogText(maxBytes)

  expect(text).toBe(latest)
  expect(Buffer.byteLength(text)).toBe(maxBytes)
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(getRuntimeLogPath(), {
    encoding: 'utf8', position: Buffer.byteLength(prefix) - 1, length: maxBytes + 1,
  })
})

it('retains every complete line when the tail starts at a line boundary', async () => {
  const latest = jsonLine(maxBytes / 2) + jsonLine(maxBytes / 2)
  setLogFile(jsonLine(75) + latest)

  expect(await readRuntimeLogText(maxBytes)).toBe(latest)
})

it('discards a partial first line while retaining the following complete lines', async () => {
  const latest = `${JSON.stringify({ event: 'upstream.request' })}\n${JSON.stringify({ event: 'upstream.response' })}\n`
  const bytes = setLogFile(jsonLine(5000) + latest)

  expect(await readRuntimeLogText(maxBytes)).toBe(latest)
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(getRuntimeLogPath(), {
    encoding: 'utf8', position: bytes.length - maxBytes - 1, length: maxBytes + 1,
  })
})

it.each(['中', '🙂'])('discards a leading UTF-8 fragment of %s without changing complete lines', async character => {
  const latest = `${JSON.stringify({ note: '中文🙂' })}\n`
  const bytes = setLogFile(`${JSON.stringify({ note: character.repeat(2000) + 'xx' })}\n` + latest)
  const tailStart = bytes.length - maxBytes
  expect(bytes[tailStart] & 0xc0).toBe(0x80)
  expect(bytes[tailStart - 1] & 0xc0).toBe(0x80)

  expect(await readRuntimeLogText(maxBytes)).toBe(latest)
})

it.each([75, maxBytes])('retains the entire %i-byte file within the tail limit', async size => {
  const text = jsonLine(size)
  setLogFile(text)

  expect(await readRuntimeLogText(maxBytes)).toBe(text)
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(getRuntimeLogPath(), {
    encoding: 'utf8', position: 0, length: maxBytes,
  })
})

it('returns no incomplete line when the tail contains no complete record', async () => {
  setLogFile(jsonLine(5000))

  expect(await readRuntimeLogText(maxBytes)).toBe('')
})

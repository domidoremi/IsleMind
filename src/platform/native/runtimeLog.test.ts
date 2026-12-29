import { Buffer } from 'node:buffer'
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as FileSystem from 'expo-file-system/legacy'
import { logMcpOperation } from '@/services/runtimeHealthLog'
import { appendRuntimeLog, clearRuntimeLog, getRuntimeLogInfo, getRuntimeLogPath, readRuntimeLogText, readStoredRuntimeLogOptions } from './runtimeLog'

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///documents/',
  cacheDirectory: null,
  EncodingType: { UTF8: 'utf8', Base64: 'base64' },
  getInfoAsync: jest.fn(),
  readAsStringAsync: jest.fn(),
  writeAsStringAsync: jest.fn(),
  deleteAsync: jest.fn(),
}))

const maxBytes = 4096

beforeEach(() => {
  jest.mocked(AsyncStorage.getItem).mockReset()
  jest.mocked(FileSystem.getInfoAsync).mockReset()
  jest.mocked(FileSystem.readAsStringAsync).mockReset()
  jest.mocked(FileSystem.writeAsStringAsync).mockReset()
  jest.mocked(FileSystem.deleteAsync).mockReset()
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
    const range = bytes.subarray(position, position + (options?.length ?? bytes.length))
    // iOS rejects a UTF-8 range beginning within a multibyte character.
    return options?.encoding === 'base64' ? range.toString('base64') : new TextDecoder('utf-8', { fatal: true }).decode(range)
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
    encoding: 'base64', position: Buffer.byteLength(prefix) - 1, length: maxBytes + 1,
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
    encoding: 'base64', position: bytes.length - maxBytes - 1, length: maxBytes + 1,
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
  await expect(readRuntimeLogText(maxBytes, { throwOnError: true })).rejects.toThrow()
})

it('returns empty text for an absent or empty file even for an explicit copy', async () => {
  setLogFile('')
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({ exists: false, uri: getRuntimeLogPath(), isDirectory: false })
  await expect(readRuntimeLogText(undefined, { throwOnError: true })).resolves.toBe('')
  await expect(readRuntimeLogText(undefined, { throwOnError: true })).resolves.toBe('')
})

it('distinguishes missing files from unavailable metadata when sharing a log', async () => {
  jest.mocked(FileSystem.getInfoAsync).mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ exists: false, uri: getRuntimeLogPath(), isDirectory: false })
  expect(await getRuntimeLogInfo()).toMatchObject({ unavailable: true })
  expect(await getRuntimeLogInfo()).toEqual({ path: getRuntimeLogPath(), exists: false, size: 0 })
})

it.each(['inspection', 'read'] as const)('reports %s errors for copying but allows best-effort diagnostics', async stage => {
  const error = new Error('log storage unavailable')
  setLogFile(jsonLine(75))
  if (stage === 'inspection') jest.mocked(FileSystem.getInfoAsync).mockRejectedValue(error)
  else jest.mocked(FileSystem.readAsStringAsync).mockRejectedValue(error)

  await expect(readRuntimeLogText(undefined, { throwOnError: true })).rejects.toBe(error)
  await expect(readRuntimeLogText()).resolves.toBe('')
})

describe('runtime log reads', () => {
  it.each([
    { operation: 'metadata', read: getRuntimeLogInfo },
    { operation: 'tail', read: () => readRuntimeLogText(undefined, { throwOnError: true }) },
  ])('reports inspection failure while reading the $operation and can retry', async ({ operation, read }) => {
    const text = 'synthetic log\n'
    const bytes = setLogFile(text)
    const error = new Error('Unable to inspect file:///private/fixture/runtime.jsonl')
    jest.mocked(FileSystem.getInfoAsync).mockRejectedValueOnce(error)

    if (operation === 'metadata') {
      await expect(read()).resolves.toEqual({ path: getRuntimeLogPath(), exists: false, size: 0, unavailable: true })
    } else {
      await expect(read()).rejects.toBe(error)
    }
    await expect(read()).resolves.toEqual(operation === 'metadata'
      ? { path: getRuntimeLogPath(), exists: true, size: bytes.length }
      : text)
  })

  it('reports content read failure and returns the tail when retried', async () => {
    const text = 'synthetic log\n'
    setLogFile(text)
    const error = new Error('Unable to read file:///private/fixture/runtime.jsonl')
    jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(error)

    await expect(readRuntimeLogText(undefined, { throwOnError: true })).rejects.toBe(error)
    await expect(readRuntimeLogText()).resolves.toBe(text)
  })

  it.each([false, true])('does not read the content of a missing or zero-byte log (exists: %s)', async exists => {
    if (exists) setLogFile('')
    else jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({ exists, uri: getRuntimeLogPath(), isDirectory: false })

    await expect(getRuntimeLogInfo()).resolves.toEqual({ path: getRuntimeLogPath(), exists, size: 0 })
    await expect(readRuntimeLogText()).resolves.toBe('')
    expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  })

  it('skips file system calls when no platform log storage is available', async () => {
    const directory = jest.replaceProperty(FileSystem, 'documentDirectory', null)
    try {
      await expect(getRuntimeLogInfo()).resolves.toEqual({ path: getRuntimeLogPath(), exists: false, size: 0 })
      await expect(readRuntimeLogText()).resolves.toBe('')
      expect(FileSystem.getInfoAsync).not.toHaveBeenCalled()
      expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
    } finally {
      directory.restore()
    }
  })

  it('rejects a directory in place of the runtime log file without reading it', async () => {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true, uri: getRuntimeLogPath(), isDirectory: true, size: 0, modificationTime: 0,
    })

    await expect(readRuntimeLogText(undefined, { throwOnError: true })).rejects.toThrow('Runtime log path is a directory')
    await expect(readRuntimeLogText()).resolves.toBe('')
    expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  })
})

describe('runtime log clearing', () => {
  const settings = JSON.stringify({ runtimeLogEnabled: true, runtimeLogMaxBytes: maxBytes })
  const absent = { exists: false, uri: getRuntimeLogPath(), isDirectory: false } as const

  it.each([true, false])('does not recreate a cleared log from a pending MCP settings read (exists: %s)', async exists => {
    if (exists) setLogFile(jsonLine(75))
    else jest.mocked(FileSystem.getInfoAsync).mockResolvedValue(absent)
    const pending = Promise.withResolvers<string>()
    jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(pending.promise).mockResolvedValue(settings)
    const log = (id: string) => logMcpOperation({
      phase: 'manifest_refresh', status: 'done',
      server: { id, name: id, transport: 'streamable-http', status: 'connected', url: 'https://example.invalid/' },
    })

    const previous = log('previous')
    expect(AsyncStorage.getItem).toHaveBeenCalledTimes(1)
    await clearRuntimeLog()
    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(exists ? 1 : 0)
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue(absent)
    pending.resolve(settings)
    await previous
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()

    await log('current')
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
    expect(JSON.parse(jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1])).toMatchObject({
      event: 'mcp.operation', serverId: 'current',
    })
  })

  it('orders delayed appends against successful and failed clears without dropping newer events', async () => {
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(settings)
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue(absent)
    const previous = await readStoredRuntimeLogOptions()
    const first = clearRuntimeLog()
    const stale = appendRuntimeLog('storage.operation', { marker: 'before' }, previous)
    const current = await readStoredRuntimeLogOptions()
    await Promise.all([first, stale])
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()

    const failure = new Error('inspection failed')
    jest.mocked(FileSystem.getInfoAsync).mockRejectedValueOnce(failure)
    const second = clearRuntimeLog()
    const retained = appendRuntimeLog('storage.operation', { marker: 'after' }, current)
    await expect(second).rejects.toBe(failure)
    await retained
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
    expect(JSON.parse(jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]).marker).toBe('after')
  })

  it.each(['inspection', 'deletion'] as const)('reports a failed %s and keeps subsequent log operations usable', async stage => {
    const original = `${JSON.stringify({ marker: 'retained log' })}\n`
    const error = new Error(`Synthetic log ${stage} failure`)
    setLogFile(original)
    if (stage === 'inspection') jest.mocked(FileSystem.getInfoAsync).mockRejectedValueOnce(error)
    else jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(error)

    await expect(clearRuntimeLog()).rejects.toBe(error)
    expect(await readRuntimeLogText(maxBytes)).toBe(original)

    await appendRuntimeLog('storage.operation', { marker: 'after failed clear' }, { enabled: true, maxBytes })
    const written = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]
    expect(written.trimEnd().split('\n').map(line => JSON.parse(line).marker)).toEqual(['retained log', 'after failed clear'])

    jest.mocked(FileSystem.deleteAsync).mockResolvedValueOnce(undefined)
    await expect(clearRuntimeLog()).resolves.toBeUndefined()
    expect(FileSystem.deleteAsync).toHaveBeenLastCalledWith(getRuntimeLogPath(), { idempotent: true })
  })

  it('keeps clearing an absent log idempotent', async () => {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({ exists: false, uri: getRuntimeLogPath(), isDirectory: false })

    await expect(clearRuntimeLog()).resolves.toBeUndefined()

    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  })
})

describe('runtime log retention', () => {
  function labelledLine(index: number): string {
    const record = { marker: `recent-${index}`, note: '' }
    record.note = 'x'.repeat(512 - Buffer.byteLength(`${JSON.stringify(record)}\n`))
    return `${JSON.stringify(record)}\n`
  }

  it.each(['failure', 'empty read'] as const)('preserves existing entries on a transient %s and resumes at the next append', async outcome => {
    setLogFile(labelledLine(0))
    if (outcome === 'failure') jest.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('read unavailable'))
    else jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce('')

    const failed = appendRuntimeLog('storage.operation', { marker: 'unreadable' }, { enabled: true, maxBytes })
    const next = appendRuntimeLog('storage.operation', { marker: 'next' }, { enabled: true, maxBytes })
    await Promise.all([failed, next])

    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
    const written = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]
    expect(written.trimEnd().split('\n').map(line => JSON.parse(line).marker)).toEqual(['recent-0', 'next'])
  })

  it('keeps the full new event when its final newline fits exactly', async () => {
    setLogFile(labelledLine(0))
    const details = [...Array.from({ length: 24 }, () => 'x'.repeat(160)), '']
    const sample = { details, schema: 'islemind.runtime-log.v1', ts: new Date().toISOString(), event: 'upstream.error', level: 'error' }
    details[details.length - 1] = 'y'.repeat(maxBytes - Buffer.byteLength(JSON.stringify(sample)) - 1)

    await appendRuntimeLog('upstream.error', { details }, { enabled: true, maxBytes })

    const written = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]
    expect(Buffer.byteLength(written)).toBe(maxBytes)
    expect(JSON.parse(written).details).toEqual(details)
  })

  it('keeps a bounded summary rather than an oversized new entry and preserves recent history', async () => {
    const recent = labelledLine(0)
    setLogFile(recent)
    const details = Array.from({ length: 20 }, () => '日志🙂'.repeat(30))
    await appendRuntimeLog('upstream.error', { details }, { enabled: true, maxBytes })

    const written = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]
    expect(Buffer.byteLength(written)).toBeLessThanOrEqual(maxBytes)
    expect(written.startsWith(recent)).toBe(true)
    expect(written.endsWith('\n')).toBe(true)
    expect(JSON.parse(written.slice(recent.length))).toEqual({
      schema: 'islemind.runtime-log.v1', ts: expect.any(String), event: 'upstream.error', level: 'error', truncated: true,
    })
  })

  it.each([8, 9])('retains the newest complete records from an existing %i-line file at or above capacity', async count => {
    const lines = Array.from({ length: count }, (_, index) => labelledLine(index))
    const bytes = setLogFile(lines.join(''))

    await appendRuntimeLog('storage.operation', { marker: 'latest' }, { enabled: true, maxBytes })

    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
    const written = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]
    const entries = written.trimEnd().split('\n').map(line => JSON.parse(line))
    expect(entries.map(entry => entry.marker)).toEqual([
      ...Array.from({ length: 7 }, (_, index) => `recent-${count - 7 + index}`), 'latest',
    ])
    expect(Buffer.byteLength(written)).toBeLessThanOrEqual(maxBytes)
    expect(FileSystem.readAsStringAsync).toHaveBeenCalledTimes(1)
    expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(getRuntimeLogPath(), {
      encoding: bytes.length > maxBytes ? 'base64' : 'utf8', position: Math.max(0, bytes.length - maxBytes - 1),
      length: maxBytes + (bytes.length > maxBytes ? 1 : 0),
    })
  })

  it('discards an oversized leading record while preserving the following UTF-8 records', async () => {
    const recent = `${JSON.stringify({ marker: 'recent', note: '中文🙂' })}\n`
    setLogFile(jsonLine(5000) + recent)

    await appendRuntimeLog('storage.operation', { marker: 'latest' }, { enabled: true, maxBytes })

    const written = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]
    const entries = written.trimEnd().split('\n').map(line => JSON.parse(line))
    expect(entries.map(entry => entry.marker)).toEqual(['recent', 'latest'])
    expect(entries[0].note).toBe('中文🙂')
    expect(Buffer.byteLength(written)).toBeLessThanOrEqual(maxBytes)
  })

  it.each(['中', '🙂'])('retains complete history when the write window begins inside a UTF-8 %s character', async character => {
    const recent = `${JSON.stringify({ marker: 'recent', note: '中文🙂' })}\n`
    const bytes = setLogFile(`${JSON.stringify({ note: character.repeat(2000) + 'xxx' })}\n` + recent)
    expect(bytes[bytes.length - maxBytes - 1] & 0xc0).toBe(0x80)

    await appendRuntimeLog('storage.operation', { marker: 'latest' }, { enabled: true, maxBytes })

    const written = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]
    const entries = written.trimEnd().split('\n').map(line => JSON.parse(line))
    expect(entries.map(entry => entry.marker)).toEqual(['recent', 'latest'])
    expect(entries[0].note).toBe('中文🙂')
  })
})

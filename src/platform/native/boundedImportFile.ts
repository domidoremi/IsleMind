import { File as ExpoFile, FileMode } from 'expo-file-system'
import * as FileSystem from 'expo-file-system/legacy'
import { throwIfAborted } from '@/core/abortSignal'

import { readContentUriBytes } from './contentUriReader'

export const MAX_IMPORT_TEXT_FILE_BYTES = 20 * 1024 * 1024
export const MAX_IMPORT_JSON_FILE_BYTES = 64 * 1024 * 1024

export function assertImportFileSize(size: number | undefined, limitBytes: number): void {
  if (typeof size === 'number' && Number.isFinite(size) && size > limitBytes) {
    throw new Error('error.fileTooLarge')
  }
}

export async function assertImportFileSizeByUri(
  uri: string,
  options: {
    size?: number
    limitBytes: number
    signal?: AbortSignal
  },
): Promise<number | undefined> {
  const size = await resolveImportFileSize(uri, options.size, options.signal)
  throwIfAborted(options.signal)
  assertImportFileSize(size, options.limitBytes)
  return size
}

interface Utf8ImportOptions {
  size?: number
  limitBytes: number
  signal?: AbortSignal
  /** Web pickers provide a File; Expo's native filesystem cannot read blob URLs. */
  file?: Pick<Blob, 'size' | 'arrayBuffer' | 'slice'>
}

const IMPORT_CHUNK_BYTES = 256 * 1024

export class InvalidUtf8ImportError extends Error {}

export async function readUtf8ImportFile(uri: string, options: Utf8ImportOptions): Promise<string> {
  return (await readUtf8ImportFileWithSize(uri, options)).text
}

export async function readUtf8ImportFileWithSize(
  uri: string,
  options: Utf8ImportOptions,
): Promise<{ text: string; size: number }> {
  const { signal, limitBytes } = options
  throwIfAborted(signal)
  // Keep the BOM for the format parser. A literal U+FFFD is valid; only bad bytes are rejected.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const parts: string[] = []
  let size = 0
  function decode(bytes?: Uint8Array) {
    try {
      parts.push(decoder.decode(bytes, { stream: bytes !== undefined }))
    } catch (error) {
      if (error instanceof TypeError) throw new InvalidUtf8ImportError('error.invalidUtf8')
      throw error
    }
  }
  try {
    for await (const bytes of importByteChunks(uri, options)) {
      throwIfAborted(signal)
      size += bytes.byteLength
      assertImportFileSize(size, limitBytes)
      decode(bytes)
    }
  } catch (error) {
    throwIfAborted(signal)
    throw error
  }
  throwIfAborted(signal)
  decode() // Reject an incomplete final character, including one split across reads.
  return { text: parts.join(''), size }
}

async function* importByteChunks(uri: string, options: Utf8ImportOptions): AsyncIterable<Uint8Array> {
  const { file, limitBytes, signal } = options
  if (file) {
    assertImportFileSize(file.size, limitBytes)
    if (file.size <= IMPORT_CHUNK_BYTES) {
      yield new Uint8Array(await file.arrayBuffer())
      return
    }
    for (let offset = 0; offset < file.size; offset += IMPORT_CHUNK_BYTES) {
      throwIfAborted(signal)
      const end = Math.min(offset + IMPORT_CHUNK_BYTES, file.size)
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer())
      if (bytes.byteLength !== end - offset) throw new Error('error.importReadFailed')
      yield bytes
    }
    return
  }

  const size = await assertImportFileSizeByUri(uri, options)
  throwIfAborted(signal)
  if (isContentUri(uri)) {
    let bytes: Uint8Array
    try {
      bytes = await new ExpoFile(uri).bytes()
    } catch {
      throwIfAborted(signal)
      if (size === undefined) throw new Error('error.importReadFailed')
      bytes = new Uint8Array(await readContentUriBytes(uri, signal))
    }
    yield bytes
    return
  }

  const source = new ExpoFile(uri)
  const length = source.size
  assertImportFileSize(length, limitBytes)
  if (length <= IMPORT_CHUNK_BYTES) {
    yield await source.bytes()
    return
  }

  // A backup can be 64 MiB. Do not retain a second complete binary copy while decoding it.
  const handle = source.open(FileMode.ReadOnly)
  try {
    let offset = 0
    while (offset < length) {
      throwIfAborted(signal)
      const chunk = handle.readBytes(Math.min(IMPORT_CHUNK_BYTES, length - offset))
      offset += chunk.byteLength
      if (!chunk.byteLength || handle.offset !== offset) throw new Error('error.importReadFailed')
      yield chunk
      // Native handle reads are synchronous. Let a cancellation or navigation run between them.
      if (offset < length) await new Promise<void>(resolve => setTimeout(resolve, 0))
    }
    if (handle.size !== length) throw new Error('error.importReadFailed')
  } finally {
    handle.close()
  }
}

export async function readBlobImportBase64(
  file: Pick<Blob, 'size' | 'arrayBuffer'>,
  limitBytes: number,
  signal?: AbortSignal,
): Promise<{ size: number; base64: string }> {
  throwIfAborted(signal)
  assertImportFileSize(file.size, limitBytes)
  let buffer: ArrayBuffer
  try {
    buffer = await file.arrayBuffer()
  } catch (error) {
    throwIfAborted(signal)
    throw error
  }
  throwIfAborted(signal)
  const bytes = new Uint8Array(buffer)
  assertImportFileSize(bytes.byteLength, limitBytes)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return { size: bytes.byteLength, base64: btoa(binary) }
}

export function isFileTooLargeError(error: unknown): boolean {
  return error instanceof Error && error.message === 'error.fileTooLarge'
}

export async function deleteTemporaryImportCopy(
  uri: string | undefined | null,
  options: {
    assumeTemporaryCopy?: boolean
  } = {},
): Promise<void> {
  // A provider URI still belongs to the user, even when a cached copy was requested.
  if (!uri || isContentUri(uri)) return
  if (!options.assumeTemporaryCopy && !isTemporaryImportCopyUri(uri)) return
  if (uri.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(uri)
    return
  }
  await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
}

export function formatImportSizeLimit(limitBytes: number): string {
  const megabytes = limitBytes / 1024 / 1024
  return `${Number.isInteger(megabytes) ? megabytes : megabytes.toFixed(1)} MiB`
}

async function resolveImportFileSize(
  uri: string,
  declaredSize: number | undefined,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (typeof declaredSize === 'number' && Number.isFinite(declaredSize) && declaredSize >= 0) {
    return declaredSize
  }
  try {
    const info = await getImportFileInfo(uri, signal)
    if (!info.exists) return undefined
    return typeof info.size === 'number' && Number.isFinite(info.size) && info.size >= 0
      ? info.size
      : undefined
  } catch {
    throwIfAborted(signal)
    return undefined
  }
}

/** Only metadata can be abandoned: finish content reads and transforms before removing their files. */
export function getImportFileInfo(uri: string, signal?: AbortSignal): Promise<FileSystem.FileInfo> {
  throwIfAborted(signal)
  const promise = FileSystem.getInfoAsync(uri)
  if (!signal) return promise
  // The legacy Expo metadata API cannot be cancelled, so stop waiting when the caller aborts.
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      try {
        throwIfAborted(signal)
      } catch (error) {
        reject(error)
      }
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

function isTemporaryImportCopyUri(uri: string | undefined | null): uri is string {
  if (!uri) return false
  const cacheDirectory = normalizeDirectoryUri(FileSystem.cacheDirectory)
  const documentDirectory = normalizeDirectoryUri(FileSystem.documentDirectory)
  const normalizedUri = normalizeDirectoryUri(uri)
  if (!cacheDirectory || !documentDirectory) return false
  return normalizedUri.startsWith(cacheDirectory) && !normalizedUri.startsWith(documentDirectory)
}

function normalizeDirectoryUri(uri: string | undefined | null): string {
  if (!uri) return ''
  return uri.replace(/\/+$/, '') + '/'
}

function isContentUri(uri: string): boolean {
  return /^content:\/\//i.test(uri)
}

/** Check the final file without allocating a second, UTF-8 encoded copy of a large backup. */
export function exceedsUtf8ByteLimit(text: string, limitBytes: number): boolean {
  // Each UTF-16 code unit takes 1–3 bytes, including replacements for lone surrogates.
  if (text.length > limitBytes) return true
  if (text.length * 3 <= limitBytes) return false
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const point = text.codePointAt(i)!
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4
    if (bytes > limitBytes) return true
    if (point > 0xffff) i++
  }
  return false
}

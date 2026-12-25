import * as FileSystem from 'expo-file-system/legacy'
import { throwIfAborted } from '@/core/abortSignal'

import { readContentUriUtf8 } from './contentUriReader'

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

export async function readUtf8ImportFile(
  uri: string,
  options: {
    size?: number
    limitBytes: number
    signal?: AbortSignal
    /** Web pickers provide a File; Expo's native filesystem cannot read blob URLs. */
    file?: Pick<Blob, 'size' | 'text'>
  },
): Promise<string> {
  throwIfAborted(options.signal)
  if (options.file) {
    assertImportFileSize(options.file.size, options.limitBytes)
    let text: string
    try {
      text = await options.file.text()
    } catch (error) {
      throwIfAborted(options.signal)
      throw error
    }
    throwIfAborted(options.signal)
    assertUtf8TextSize(text, options.limitBytes)
    return text
  }
  const size = await assertImportFileSizeByUri(uri, {
    size: options.size,
    limitBytes: options.limitBytes,
    signal: options.signal,
  })
  throwIfAborted(options.signal)
  let text: string
  try {
    text = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.UTF8 })
  } catch (error) {
    throwIfAborted(options.signal)
    if (!isContentUri(uri)) throw error
    return readUtf8ContentUri(uri, options.limitBytes, size, options.signal)
  }
  throwIfAborted(options.signal)
  assertUtf8TextSize(text, options.limitBytes)
  return text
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
  if (!uri) return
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

async function readUtf8ContentUri(
  uri: string,
  limitBytes: number,
  size: number | undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (typeof size !== 'number' || !Number.isFinite(size)) {
    throw new Error('error.importReadFailed')
  }
  const text = await readContentUriUtf8(uri, signal)
  throwIfAborted(signal)
  assertUtf8TextSize(text, limitBytes)
  return text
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

function assertUtf8TextSize(text: string, limitBytes: number): void {
  if (exceedsUtf8ByteLimit(text, limitBytes)) throw new Error('error.fileTooLarge')
}

import * as FileSystem from 'expo-file-system/legacy'
import * as ImagePicker from 'expo-image-picker'
import * as DocumentPicker from 'expo-document-picker'
import { Platform } from 'react-native'
import { throwIfAborted } from '@/core/abortSignal'
import { pickBrowserFile } from '@/platform/native/browserFilePicker'
import type { Attachment, AttachmentType } from '@/types/chatContracts'
import { smartCompressImage } from './imageCompression'
import { assertImportFileSize, assertImportFileSizeByUri, deleteTemporaryImportCopy, isFileTooLargeError, MAX_IMPORT_TEXT_FILE_BYTES, readBlobImportBase64 } from '@/platform/native/boundedImportFile'

const DOCUMENT_MIME_TYPES = ['image/*', 'application/pdf', 'text/*', 'application/json', 'application/javascript', 'application/xml', 'text/xml']
const DOCUMENT_EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.js': 'application/javascript',
  '.xml': 'application/xml',
}
const DOCUMENT_BROWSER_ACCEPT = [...DOCUMENT_MIME_TYPES, ...Object.keys(DOCUMENT_EXTENSION_MIME_TYPES)]

export function classifyAttachmentPickerFailure(error: unknown): 'too-large' | 'unsupported-type' | 'unavailable' {
  if (isFileTooLargeError(error)) return 'too-large'
  // Expo Web rejects unsupported media with a message, without a separate error code.
  if (error instanceof Error && error.message.startsWith('Unsupported file type:')) return 'unsupported-type'
  return 'unavailable'
}

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function assertFileSize(uri: string, size: number | undefined, signal?: AbortSignal) {
  return assertImportFileSizeByUri(uri, { size, limitBytes: MAX_IMPORT_TEXT_FILE_BYTES, signal })
}

function getAttachmentType(mimeType: string): AttachmentType {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType === 'application/pdf') return 'pdf'
  if (mimeType.startsWith('text/') || mimeType.includes('json') || mimeType.includes('javascript') || mimeType.includes('xml')) return 'text'
  return 'document'
}

function resolveDocumentMimeType(name: string, mimeType?: string): string {
  // Pickers may omit the MIME for known files. Never replace an explicit type.
  if (mimeType && mimeType !== 'application/octet-stream') return mimeType
  const extension = /\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase()
  return (extension && DOCUMENT_EXTENSION_MIME_TYPES[extension]) || 'application/octet-stream'
}

async function readNativeAttachmentFile(uri: string, declaredSize?: number, signal?: AbortSignal): Promise<{ size: number; base64: string }> {
  throwIfAborted(signal)
  await assertFileSize(uri, declaredSize, signal)
  throwIfAborted(signal)
  const base64 = await FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
  })
  throwIfAborted(signal)
  // Expo's native reader returns padded Base64 without line wrapping.
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const size = base64.length / 4 * 3 - padding
  assertImportFileSize(size, MAX_IMPORT_TEXT_FILE_BYTES)
  return { size, base64 }
}

export async function pickImage(signal?: AbortSignal): Promise<Attachment | null> {
  throwIfAborted(signal)
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    // Preserve the source format; smartCompressImage owns transcoding and its MIME metadata.
    quality: 1,
    base64: false,
  })

  if (result.canceled || !result.assets[0]) return null

  return buildCompressedImageAttachment(result.assets[0], 'image', signal)
}

export async function takePhoto(signal?: AbortSignal): Promise<Attachment | null> {
  throwIfAborted(signal)
  // iOS checks existing permission when launching; Android requests it itself.
  if (Platform.OS === 'ios') {
    const permission = await ImagePicker.requestCameraPermissionsAsync()
    throwIfAborted(signal)
    if (!permission.granted) throw new Error('Camera permission is required to take a photo.')
  }
  const result = await ImagePicker.launchCameraAsync({
    quality: 1,
    base64: false,
  })

  if (result.canceled || !result.assets[0]) return null

  return buildCompressedImageAttachment(result.assets[0], 'photo', signal)
}

export async function pickDocument(signal?: AbortSignal): Promise<Attachment | null> {
  if (Platform.OS === 'web') {
    const file = await pickBrowserFile(DOCUMENT_BROWSER_ACCEPT, signal ?? new AbortController().signal)
    if (!file) return null
    const payload = await readBlobImportBase64(file, MAX_IMPORT_TEXT_FILE_BYTES, signal)
    const mimeType = resolveDocumentMimeType(file.name, file.type)
    return { id: generateId(), type: getAttachmentType(mimeType), uri: '', name: file.name, mimeType, ...payload }
  }

  throwIfAborted(signal)
  let importUri: string | undefined
  try {
    const result = await DocumentPicker.getDocumentAsync({
      type: DOCUMENT_MIME_TYPES,
      copyToCacheDirectory: true,
      base64: false,
    })

    if (result.canceled || !result.assets[0]) return null

    const asset = result.assets[0]
    importUri = asset.uri
    throwIfAborted(signal)

    const mimeType = resolveDocumentMimeType(asset.name, asset.mimeType)
    const payload = asset.file ? await readBlobImportBase64(asset.file, MAX_IMPORT_TEXT_FILE_BYTES, signal)
      : await readNativeAttachmentFile(importUri, asset.size, signal)

    return {
      id: generateId(),
      type: getAttachmentType(mimeType),
      uri: importUri,
      name: asset.name,
      mimeType,
      ...payload,
    }
  } finally {
    await deleteTemporaryImportCopy(importUri, { assumeTemporaryCopy: true })
  }
}

export function getAttachmentIcon(type: AttachmentType): string {
  switch (type) {
    case 'image': return 'image'
    case 'pdf': return 'file-text'
    case 'text': return 'file-code'
    case 'document': return 'file'
  }
}

async function cleanupImageAttachmentCopies(input: {
  originalUri?: string
  compressedUri?: string
}): Promise<void> {
  const cleanup: Promise<void>[] = []
  if (input.originalUri) {
    cleanup.push(deleteTemporaryImportCopy(input.originalUri))
  }
  if (input.compressedUri && input.compressedUri !== input.originalUri) {
    cleanup.push(deleteTemporaryImportCopy(input.compressedUri, { assumeTemporaryCopy: true }))
  }
  await Promise.all(cleanup)
}

function defaultImageName(stem: string, mimeType: string): string {
  const format = /^image\/(jpe?g|png|apng|webp|gif|bmp|heic|heif|avif|tiff|svg\+xml)(?:;|$)/i.exec(mimeType)?.[1].toLowerCase()
  if (!format) return stem
  const extension = format === 'jpeg' ? 'jpg' : format === 'svg+xml' ? 'svg' : format
  return `${stem}.${extension}`
}

async function buildCompressedImageAttachment(
  asset: {
    uri: string
    fileName?: string | null
    mimeType?: string | null
    fileSize?: number | null
    file?: File
  },
  defaultStem: string,
  signal?: AbortSignal,
): Promise<Attachment> {
  // Web pickers expose a File; the native filesystem cannot read its blob URL.
  if (asset.file) {
    try {
      throwIfAborted(signal)
      // The browser's accept filter is a hint. Expo can also return a video here.
      const mimeType = asset.file.type || asset.mimeType
      if (!mimeType?.startsWith('image/')) throw new Error('Unsupported file type: expected an image.')
      const payload = await readBlobImportBase64(asset.file, MAX_IMPORT_TEXT_FILE_BYTES, signal)
      throwIfAborted(signal)
      return {
        id: generateId(),
        type: 'image',
        uri: asset.uri,
        name: asset.fileName || asset.file.name || defaultImageName(defaultStem, mimeType),
        mimeType,
        ...payload,
      }
    } finally {
      await deleteTemporaryImportCopy(asset.uri, { assumeTemporaryCopy: true })
    }
  }

  let compressedUri: string | undefined
  try {
    throwIfAborted(signal)
    await assertFileSize(asset.uri, asset.fileSize ?? undefined, signal)
    throwIfAborted(signal)

    // 自动压缩图片
    const compressed = await smartCompressImage(asset.uri, signal)
    compressedUri = compressed.uri
    throwIfAborted(signal)
    const payload = await readNativeAttachmentFile(compressedUri, compressed.compressedSize, signal)
    throwIfAborted(signal)
    const mimeType = compressed.mimeType ?? (asset.mimeType || 'image/jpeg')
    // Without a display name Expo Android returns the cache file name, even for HEIC copied to .jpeg.
    const cacheName = Platform.OS === 'android' && asset.fileName && asset.uri.endsWith('/ImagePicker/' + asset.fileName)
    const sourceName = asset.fileName && !cacheName ? asset.fileName : defaultImageName(defaultStem, mimeType)
    const extensionStart = sourceName.lastIndexOf('.')
    const name = compressed.mimeType && !/\.jpe?g$/i.test(sourceName)
      ? `${extensionStart > 0 ? sourceName.slice(0, extensionStart) : sourceName}.jpg`
      : sourceName

    return {
      id: generateId(),
      type: 'image',
      uri: compressedUri,
      name,
      mimeType,
      ...payload,
    }
  } finally {
    await cleanupImageAttachmentCopies({ originalUri: asset.uri, compressedUri })
  }
}

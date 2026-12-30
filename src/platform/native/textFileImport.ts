import * as DocumentPicker from 'expo-document-picker'
import { File as ExpoFile } from 'expo-file-system'
import { Platform } from 'react-native'
import { throwIfAborted } from '@/core/abortSignal'
import { assertImportFileSize, assertImportFileSizeByUri, deleteTemporaryImportCopy } from './boundedImportFile'
import { pickBrowserFile } from './browserFilePicker'
import { readContentUriBytes } from './contentUriReader'

async function readNativeTextBytes(uri: string, size: number | undefined, limitBytes: number, signal: AbortSignal) {
  const knownSize = await assertImportFileSizeByUri(uri, { size, limitBytes, signal })
  throwIfAborted(signal)
  try {
    return await new ExpoFile(uri).bytes()
  } catch (error) {
    throwIfAborted(signal)
    if (knownSize === undefined || !/^content:\/\//i.test(uri)) throw error
    return new Uint8Array(await readContentUriBytes(uri, signal))
  }
}

export async function pickTextFile(options: {
  signal: AbortSignal
  limitBytes: number
  accept: readonly string[]
  mimeTypes: string[]
  validateName: (name: string) => void
}): Promise<{ name: string; text: string } | undefined> {
  const { signal } = options
  let temporaryUri: string | undefined
  try {
    throwIfAborted(signal)
    let name: string, uri: string, size: number | undefined, file: File | undefined
    if (Platform.OS === 'web') {
      // Do not defer this call: the browser requires the original user gesture.
      file = await pickBrowserFile(options.accept, signal)
      if (!file) return undefined
      name = file.name; uri = ''; size = file.size
    } else {
      const result = await DocumentPicker.getDocumentAsync({
        type: options.mimeTypes, copyToCacheDirectory: true, multiple: false,
      })
      if (result.canceled || !result.assets?.[0]) return undefined
      const asset = result.assets[0]
      name = asset.name; uri = asset.uri; size = asset.size
      temporaryUri = uri
    }
    throwIfAborted(signal)
    options.validateName(name)
    if (file) assertImportFileSize(file.size, options.limitBytes)
    const bytes = file ? new Uint8Array(await file.arrayBuffer()) : await readNativeTextBytes(uri, size, options.limitBytes, signal)
    throwIfAborted(signal)
    assertImportFileSize(bytes.byteLength, options.limitBytes)
    // Text readers replace malformed bytes. Preserve the BOM for the document parser to strip exactly once.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return { name, text }
  } finally {
    // Content reads must settle before cleanup. Never delete a user source URI.
    await deleteTemporaryImportCopy(temporaryUri)
  }
}

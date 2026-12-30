import * as DocumentPicker from 'expo-document-picker'
import { Platform } from 'react-native'
import { throwIfAborted } from '@/core/abortSignal'
import { deleteTemporaryImportCopy, readUtf8ImportFile } from './boundedImportFile'
import { pickBrowserFile } from './browserFilePicker'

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
    const text = await readUtf8ImportFile(uri, { size, file, limitBytes: options.limitBytes, signal })
    throwIfAborted(signal)
    return { name, text }
  } finally {
    // Content reads must settle before cleanup. Never delete a user source URI.
    await deleteTemporaryImportCopy(temporaryUri)
  }
}

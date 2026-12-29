import { randomUUID } from 'expo-crypto'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'
import { throwIfAborted } from '@/core/abortSignal'

/** Hand off a body-only file; a closed share sheet does not establish that it was saved. */
export async function shareDocumentMarkdown(body: string, filename: string, { signal }: { signal?: AbortSignal } = {}): Promise<void> {
  throwIfAborted(signal)
  if (Platform.OS === 'web') throw new Error('Native Markdown sharing is unavailable.')
  if (!/^[^/\\:*?"<>|\u0000-\u001f\u007f]+\.md$/i.test(filename) || filename.trim() !== filename) {
    throw new TypeError('A Markdown file name is required.')
  }
  const root = FileSystem.cacheDirectory
  if (!root) throw new Error('Temporary file storage is unavailable.')
  const available = await Sharing.isAvailableAsync()
  throwIfAborted(signal)
  if (!available) throw new Error('File sharing is unavailable.')

  const directory = `${root}document-markdown-${randomUUID()}/`
  let owned = false
  let handedOff = false
  try {
    await FileSystem.makeDirectoryAsync(directory)
    owned = true
    throwIfAborted(signal)
    const uri = directory + encodeURIComponent(filename)
    await FileSystem.writeAsStringAsync(uri, body, { encoding: FileSystem.EncodingType.UTF8 })
    throwIfAborted(signal)
    handedOff = true
    await Sharing.shareAsync(uri, { mimeType: 'text/markdown', dialogTitle: filename, UTI: 'net.daringfireball.markdown' })
    throwIfAborted(signal)
  } finally {
    // Only pre-handoff files are disposable. A receiver may still be reading after dismissal or rejection.
    if (owned && !handedOff) {
      await FileSystem.deleteAsync(directory, { idempotent: true }).catch(() => {
        console.warn('Failed to remove a temporary Markdown export.')
      })
    }
  }
}

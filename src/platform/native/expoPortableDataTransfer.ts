import * as DocumentPicker from 'expo-document-picker'
import * as Crypto from 'expo-crypto'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'

import { throwIfAborted } from '@/core/abortSignal'
import {
  deleteTemporaryImportCopy,
  exceedsUtf8ByteLimit,
  isFileTooLargeError,
  readUtf8ImportFile,
} from './boundedImportFile'
import { publishPortableJsonFileToDownloads } from './androidDownloadsPublisher'
import { downloadBrowserTextFile } from './browserFileDownload'

export type ExpoPortableDataTransferSelectionResult =
  | { ok: true; json: string }
  | {
      ok: false
      reason:
        | 'selection_cancelled'
        | 'picker_failed'
        | 'file_too_large'
        | 'read_failed'
        | 'operation_cancelled'
    }

export interface ExpoPortableDataTransferOptions {
  maxImportBytes: number
  exportDialogTitle: () => string
  now?: () => Date
}

export interface ExpoPortableDataTransferPort {
  exportJsonFile(
    json: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ uri: string; publicUri?: string; sharingFailed?: true; importLimitExceeded?: true }>
  selectJsonFile(options?: { signal?: AbortSignal }): Promise<ExpoPortableDataTransferSelectionResult>
}

export function downloadBrowserJsonFile(json: string, filename: string): string {
  return downloadBrowserTextFile(json, filename, 'application/json')
}

export function createExpoPortableDataTransferPort(
  options: ExpoPortableDataTransferOptions,
): ExpoPortableDataTransferPort {
  return Object.freeze({
    async exportJsonFile(json: string, { signal }: { signal?: AbortSignal } = {}) {
      throwIfAborted(signal)
      const filename = createPortableExportFilename(options.now?.() ?? new Date())
      const warning = exceedsUtf8ByteLimit(json, options.maxImportBytes) ? { importLimitExceeded: true as const } : {}
      if (Platform.OS === 'web') {
        return { uri: downloadBrowserJsonFile(json, filename), ...warning }
      }
      const rootDirectory = FileSystem.documentDirectory ?? FileSystem.cacheDirectory
      if (!rootDirectory) throw new Error('File storage is unavailable.')

      const uri = `${rootDirectory}${filename}`
      try {
        await FileSystem.writeAsStringAsync(uri, json, { encoding: FileSystem.EncodingType.UTF8 })
      } catch (error) {
        await removeFailedExport(uri, 'Failed to remove an incomplete backup export.')
        throw error
      }
      throwIfAborted(signal)
      const publicUri = await publishPortableJsonFileToDownloads(uri, filename)
      throwIfAborted(signal)
      let sharingFailed = false
      let shareAttempted = false
      try {
        const available = await Sharing.isAvailableAsync()
        throwIfAborted(signal)
        if (!available) throw new Error('The export could not be saved to Downloads or shared.')
        const dialogTitle = options.exportDialogTitle()
        shareAttempted = true
        await Sharing.shareAsync(uri, { mimeType: 'application/json', dialogTitle, UTI: 'public.json' })
      } catch (error) {
        throwIfAborted(signal)
        if (!publicUri) {
          // After handoff a receiving app may still be reading, even if the share sheet rejected.
          if (!shareAttempted) await removeFailedExport(uri, 'Failed to remove an unshared backup export.')
          throw error
        }
        sharingFailed = true
      }
      throwIfAborted(signal)
      return { uri, ...(publicUri ? { publicUri } : {}), ...(sharingFailed ? { sharingFailed: true as const } : {}), ...warning }
    },

    async selectJsonFile(
      selectionOptions: { signal?: AbortSignal } = {},
    ): Promise<ExpoPortableDataTransferSelectionResult> {
      const { signal } = selectionOptions
      if (signal?.aborted) return cancelledSelection()
      if (Platform.OS === 'web') return selectBrowserJsonFile(options.maxImportBytes, signal)

      const selection = selectNativeJsonFile(options.maxImportBytes, signal)
      if (!signal) return selection
      // Native pickers and reads cannot be interrupted. Release the caller now,
      // but leave the worker responsible for cleanup after its read has settled.
      return new Promise((resolve, reject) => {
        const abort = () => resolve(cancelledSelection())
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        selection.then(result => {
          signal.removeEventListener('abort', abort)
          resolve(result)
        }, error => {
          signal.removeEventListener('abort', abort)
          reject(error)
        })
      })
    },
  })
}

async function selectNativeJsonFile(
  limitBytes: number,
  signal?: AbortSignal,
): Promise<ExpoPortableDataTransferSelectionResult> {
  let picked: DocumentPicker.DocumentPickerResult
  try {
    picked = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      type: ['application/json', 'text/json', 'text/plain'],
    })
  } catch {
    return signal?.aborted ? cancelledSelection() : { ok: false, reason: 'picker_failed' }
  }

  const asset = Array.isArray(picked.assets) ? picked.assets[0] : undefined
  if (!asset || typeof asset.uri !== 'string' || !asset.uri.trim()) {
    return signal?.aborted ? cancelledSelection() : { ok: false, reason: 'selection_cancelled' }
  }
  if (picked.canceled) {
    await deleteTemporaryImportCopy(asset.uri, { assumeTemporaryCopy: true })
    return signal?.aborted ? cancelledSelection() : { ok: false, reason: 'selection_cancelled' }
  }

  try {
    if (signal?.aborted) return cancelledSelection()
    const json = await readUtf8ImportFile(asset.uri, {
      size: asset.size,
      limitBytes,
      file: asset.file,
      signal,
    })
    if (signal?.aborted) return cancelledSelection()
    return { ok: true, json }
  } catch (error) {
    if (signal?.aborted) return cancelledSelection()
    if (isFileTooLargeError(error)) return { ok: false, reason: 'file_too_large' }
    return { ok: false, reason: 'read_failed' }
  } finally {
    await deleteTemporaryImportCopy(asset.uri, { assumeTemporaryCopy: true })
  }
}

function selectBrowserJsonFile(
  limitBytes: number,
  signal?: AbortSignal,
): Promise<ExpoPortableDataTransferSelectionResult> {
  return new Promise(resolve => {
    let input: HTMLInputElement | undefined
    let settled = false
    function closePicker() {
      input?.removeEventListener('cancel', dismiss)
      input?.removeEventListener('change', select)
      input?.remove()
      input = undefined
    }
    function finish(result: ExpoPortableDataTransferSelectionResult) {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      closePicker()
      resolve(result)
    }
    function dismiss() {
      finish({ ok: false, reason: 'selection_cancelled' })
    }
    function abort() {
      finish(cancelledSelection())
    }
    async function select() {
      const file = input?.files?.[0]
      if (!file) return dismiss()
      closePicker()
      try {
        const json = await readUtf8ImportFile('', { file, limitBytes, signal })
        finish({ ok: true, json })
      } catch (error) {
        finish({ ok: false, reason: isFileTooLargeError(error) ? 'file_too_large' : 'read_failed' })
      }
    }
    try {
      input = document.createElement('input')
      input.type = 'file'
      input.accept = '.json,application/json,text/json,text/plain'
      input.hidden = true
      signal?.addEventListener('abort', abort, { once: true })
      input.addEventListener('cancel', dismiss, { once: true })
      input.addEventListener('change', select, { once: true })
      document.body.appendChild(input)
      if (typeof input.showPicker === 'function') input.showPicker()
      else input.click()
    } catch {
      finish({ ok: false, reason: 'picker_failed' })
    }
  })
}

async function removeFailedExport(uri: string, warning: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true })
  } catch (cleanupError) {
    console.warn(warning, cleanupError)
  }
}

function createPortableExportFilename(now: Date): string {
  const exportId = Array.from(Crypto.getRandomBytes(16), value => value.toString(16).padStart(2, '0')).join('')
  return `islemind-export-${now.toISOString().replace(/[:.]/g, '-')}-${exportId}.json`
}

function cancelledSelection(): ExpoPortableDataTransferSelectionResult {
  return { ok: false, reason: 'operation_cancelled' }
}

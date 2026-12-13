import { throwIfAborted } from '@/core/abortSignal'
import type {
  PortableDataApplication,
  PortableDataApplicationDependencies,
  PortableDataExportOptions,
  PortableDataImportOptions,
  PortableDataImportResult,
  PortableDataTransferFailureReason,
  PortableDataTransferSelectionResult,
} from '../contracts'

export function createPortableDataApplication(
  dependencies: PortableDataApplicationDependencies,
): PortableDataApplication {
  return Object.freeze({
    async exportToJsonFileDetailed(
      options: PortableDataExportOptions = {},
    ) {
      const { signal } = options
      throwIfAborted(signal)
      const payload = await dependencies.payload.exportJson(options)
      throwIfAborted(signal)
      const file = await dependencies.transfer.exportJsonFile(payload.json, { signal })
      return {
        ...file,
        ...(payload.tavernSnapshotAudits
          ? { tavernSnapshotAudits: payload.tavernSnapshotAudits }
          : {}),
      }
    },

    async importFromJsonFileDetailed(
      options: PortableDataImportOptions = {},
    ): Promise<PortableDataImportResult> {
      if (options.signal?.aborted) return cancelledImportResult()

      let selection: PortableDataTransferSelectionResult
      try {
        selection = await dependencies.transfer.selectJsonFile(options)
      } finally {
        options.onFileSelectionSettled?.()
      }
      if (!selection.ok) return failedImportResult(selection.reason)
      if (options.signal?.aborted) return cancelledImportResult()

      const result = await dependencies.payload.importJson(selection.json, options)
      if (!result.ok) return result

      try {
        await dependencies.projections?.refresh()
      } catch (error) {
        try {
          await dependencies.reportProjectionRefreshFailure?.(error)
        } catch {
          // The durable import result remains authoritative after projection failure.
        }
      }
      return result
    },

    // Reset participants publish their own durable results, including partial success.
    async clearAllData(): Promise<void> {
      await dependencies.payload.clearAllData()
    },
  })
}

function cancelledImportResult(): PortableDataImportResult {
  return { ok: false, kind: 'invalid', reason: 'operation_cancelled' }
}

function failedImportResult(
  reason: PortableDataTransferFailureReason,
): PortableDataImportResult {
  return { ok: false, kind: 'invalid', reason }
}

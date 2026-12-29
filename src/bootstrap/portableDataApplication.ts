import {
  createPortableDataApplication,
  MAX_PORTABLE_DATA_IMPORT_BYTES,
  type PortableDataPayloadPort,
} from '@/modules/data-management'
import { createExpoPortableDataTransferPort } from '@/platform/native/expoPortableDataTransfer'
import {
  bindPortableDataApplication,
  releasePortableDataApplication,
} from '@/presentation/features/settings/portableDataCommand'
import { portableDataPayloadRuntime } from './portableDataPayload'
import { st } from '@/i18n/service'

const portableDataPayload: PortableDataPayloadPort = Object.freeze({
  exportJson: (options = {}) => portableDataPayloadRuntime.exportJson(options),
  importJson: (json: string, options = {}) => portableDataPayloadRuntime.importJson(json, options),
  clearAllData() {
    // Reset depends on scheduling. Keep it out of bootstrap, but enter the
    // shared reset queue synchronously when the user actually requests it.
    const { portableDataResetRuntime } = require('./portableDataReset') as typeof import('./portableDataReset')
    return portableDataResetRuntime.clearAllData()
  },
})

const portableDataTransfer = createExpoPortableDataTransferPort({
  maxImportBytes: MAX_PORTABLE_DATA_IMPORT_BYTES,
  exportDialogTitle: () => st('portableData.exportDialogTitle'),
})

export const portableDataApplication = createPortableDataApplication({
  payload: portableDataPayload,
  transfer: portableDataTransfer,
})

let initialized = false

export function initializePortableDataApplication(): void {
  if (initialized) return
  bindPortableDataApplication(portableDataApplication)
  initialized = true
}

type MetroHotModule = {
  hot?: {
    dispose(callback: () => void): void
  }
}

const metroHotModule = typeof module === 'undefined'
  ? undefined
  : module as unknown as MetroHotModule

if (__DEV__) {
  metroHotModule?.hot?.dispose(() => {
    releasePortableDataApplication(portableDataApplication)
  })
}

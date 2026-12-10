import { throwIfAborted } from '@/core/abortSignal'
import { pickBrowserFile } from './browserFilePicker'
import type { ExpoPortableDataTransferOptions, ExpoPortableDataTransferPort } from './expoPortableDataTransfer'

/** Browser-local files only; no fetch, upload, endpoint, credential or permission import. */
export function createAgentDefinitionFileTransfer(options: ExpoPortableDataTransferOptions): ExpoPortableDataTransferPort {
  return {
    async exportJsonFile(json, { signal } = {}) {
      throwIfAborted(signal)
      const filename = `islemind-agent-${(options.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-')}.json`
      const uri = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
      let link: HTMLAnchorElement | undefined
      try {
        link = document.createElement('a')
        link.href = uri
        link.download = filename
        document.body.appendChild(link)
        link.click()
        return { uri }
      } finally {
        try { link?.remove() } finally {
          setTimeout(() => URL.revokeObjectURL(uri), 30_000)
        }
      }
    },
    selectJsonFile({ signal } = {}) {
      if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'operation_cancelled' })
      return new Promise((resolve) => {
        let settled = false
        const finish = (result: Awaited<ReturnType<ExpoPortableDataTransferPort['selectJsonFile']>>) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', abort)
          resolve(result)
        }
        const abort = () => finish({ ok: false, reason: 'operation_cancelled' })
        signal?.addEventListener('abort', abort, { once: true })
        void pickBrowserFile(['.json', 'application/json'], signal ?? new AbortController().signal).then(async file => {
          if (settled) return
          if (!file) return finish({ ok: false, reason: signal?.aborted ? 'operation_cancelled' : 'selection_cancelled' })
          try {
            if (file.size > options.maxImportBytes) return finish({ ok: false, reason: 'file_too_large' })
            const json = await file.text()
            if (settled) return
            if (new TextEncoder().encode(json).byteLength > options.maxImportBytes) return finish({ ok: false, reason: 'file_too_large' })
            finish({ ok: true, json })
          } catch { finish({ ok: false, reason: 'read_failed' }) }
        }, () => finish({ ok: false, reason: 'picker_failed' }))
      })
    },
  }
}

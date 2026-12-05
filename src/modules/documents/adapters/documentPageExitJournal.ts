import type { DocumentRecoveryContent, DocumentRecoveryCursor } from '../document'
import { documentRecoveryRecord, parseDocumentRecoveryContent } from '../documentRecovery'

export type DocumentPageExitStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

const prefix = '@islemind/document-page-exit:'

export function createDocumentPageExitJournal(storage: () => DocumentPageExitStorage) {
  return {
    stage(cursor: DocumentRecoveryCursor, writingRevision: string | undefined, content: DocumentRecoveryContent | null) {
      // Page exit cannot wait for the SQLite worker. Keep only the outstanding
      // snapshot in this tab, fenced by the two possible SQLite revisions.
      storage().setItem(prefix + cursor.key, JSON.stringify({
        generation: cursor.generation,
        revision: cursor.revision,
        writingRevision,
        content: content === null ? null : documentRecoveryRecord(content, cursor.key),
      }))
    },
    read(key: string) {
      const storageKey = prefix + key
      let records: DocumentPageExitStorage
      let raw: string | null
      try {
        records = storage()
        raw = records.getItem(storageKey)
      } catch { return undefined }
      if (raw === null) return undefined
      return {
        match(cursor: DocumentRecoveryCursor) {
          try {
            const staged = JSON.parse(raw) as Record<string, unknown> | null
            if (!staged || staged.generation !== cursor.generation
              || (staged.revision !== cursor.revision && staged.writingRevision !== cursor.revision)) return undefined
            return { content: staged.content === null ? null : parseDocumentRecoveryContent(staged.content, key) }
          } catch { return undefined } // An invalid journal cannot override an intact SQLite record.
        },
        remove() {
          try { if (records.getItem(storageKey) === raw) records.removeItem(storageKey) }
          catch { /* A successful replay has already advanced the SQLite revision. */ }
        },
      }
    },
    clear() {
      try {
        const records = storage()
        for (let index = records.length - 1; index >= 0; index--) {
          const key = records.key(index)
          if (key?.startsWith(prefix)) records.removeItem(key)
        }
      } catch { /* The old journal has been invalidated by the committed reset. */ }
    },
  }
}

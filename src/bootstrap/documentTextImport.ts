import { throwIfAborted } from '@/core/abortSignal'
import { assertDocumentTextFileName, DOCUMENT_TEXT_IMPORT_BYTE_LIMIT, DocumentTextImportError,
  documentDraftFromTextFile, type DocumentDraft } from '@/modules/documents'
import { isFileTooLargeError } from '@/platform/native/boundedImportFile'
import { pickTextFile } from '@/platform/native/textFileImport'

export async function pickDocumentTextFile(options: { signal: AbortSignal; untitledTitle: string }): Promise<DocumentDraft | undefined> {
  try {
    const selected = await pickTextFile({
      signal: options.signal, limitBytes: DOCUMENT_TEXT_IMPORT_BYTE_LIMIT,
      accept: ['.md', '.markdown', '.txt', 'text/plain', 'text/markdown'],
      mimeTypes: ['text/*', 'application/octet-stream'], validateName: assertDocumentTextFileName,
    })
    throwIfAborted(options.signal)
    return selected ? documentDraftFromTextFile(selected.name, selected.text, options.untitledTitle) : undefined
  } catch (error) {
    throwIfAborted(options.signal)
    if (error instanceof DocumentTextImportError) throw error
    throw new DocumentTextImportError(isFileTooLargeError(error) ? 'too-large' : 'read-failed')
  }
}

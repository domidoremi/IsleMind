import { DOCUMENT_BODY_LIMIT, DOCUMENT_TITLE_LIMIT, parseDocumentDraft, type DocumentDraft } from './document'

// Every UTF-16 code unit fits in three UTF-8 bytes, plus an optional BOM.
export const DOCUMENT_TEXT_IMPORT_BYTE_LIMIT = DOCUMENT_BODY_LIMIT * 3 + 3

export class DocumentTextImportError extends Error {
  constructor(readonly reason: 'unsupported-type' | 'too-large' | 'read-failed') {
    super('Document text import failed: ' + reason)
    this.name = 'DocumentTextImportError'
  }
}

export function assertDocumentTextFileName(name: string): void {
  if (!/\.(md|markdown|txt)$/i.test(name)) throw new DocumentTextImportError('unsupported-type')
}

export function documentDraftFromTextFile(name: string, text: string, untitledTitle: string): DocumentDraft {
  assertDocumentTextFileName(name)
  const body = text.replace(/^\uFEFF/, '')
  if (body.length > DOCUMENT_BODY_LIMIT) throw new DocumentTextImportError('too-large')
  if (body.includes('\0')) throw new DocumentTextImportError('read-failed')
  const basename = name.split(/[\\/]/).pop()!.replace(/\.(md|markdown|txt)$/i, '').trim()
  const title = (basename || untitledTitle).slice(0, DOCUMENT_TITLE_LIMIT).replace(/[\uD800-\uDBFF]$/, '')
  return parseDocumentDraft({ title, body })
}

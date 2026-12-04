import { throwIfAborted, type SavedDocumentTextSnapshot } from '@/core'
import { parseSavedDocument, type DocumentRepository, type SavedDocument } from './document'

export const DOCUMENT_ATTACHMENT_TEXT_LIMIT = 48_000

export class DocumentAttachmentError extends Error {
  constructor(readonly reason: 'missing' | 'empty' | 'too-large' | 'read-failed', readonly documentId: string,
    message = `document_attachment_${reason}`, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DocumentAttachmentError'
  }
}

/** Read the committed revision only; editor drafts and origin sources are never acquired. */
export async function readSavedDocumentAttachment(repository: Pick<DocumentRepository, 'get'>,
  id: string, options: { signal?: AbortSignal } = {}): Promise<SavedDocumentTextSnapshot> {
  throwIfAborted(options.signal)
  let value: SavedDocument | undefined
  try {
    value = await repository.get(id, options)
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new DocumentAttachmentError('read-failed', id, undefined, { cause: error })
  }
  throwIfAborted(options.signal)
  if (!value) throw new DocumentAttachmentError('missing', id)
  const document = parseSavedDocument(value)
  if (document.id !== id) throw new TypeError('document_attachment_identity_mismatch')
  if (!document.body.trim()) throw new DocumentAttachmentError('empty', id)
  if (document.body.length > DOCUMENT_ATTACHMENT_TEXT_LIMIT) throw new DocumentAttachmentError('too-large', id)
  return { schema: 'islemind.document-attachment.v1', documentId: document.id, revision: document.revision,
    title: document.title, text: document.body, updatedAt: document.updatedAt }
}

import type { Attachment } from '@/types/chatContracts'
import { isSavedDocumentIdentity, throwIfAborted, type SavedDocumentTextSnapshot } from '@/core'
import { assertCapturedTextAttachments, CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT, isSavedDocumentAttachmentId, parseDocumentTextSnapshot } from '../domain/conversationTextAttachments'

/** Capture before the accepted-message durability barrier. Failure leaves the entire draft unaccepted. */
export async function captureConversationTextAttachments(attachments: readonly Attachment[],
  read: (id: string, options: { signal?: AbortSignal }) => Promise<SavedDocumentTextSnapshot>,
  options: { signal?: AbortSignal } = {}): Promise<Attachment[]> {
  throwIfAborted(options.signal)
  const references = attachments.filter(attachment => attachment.savedDocumentId !== undefined)
  if (references.length > CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT) throw new TypeError('too_many_document_attachments')
  const captured: Attachment[] = []
  for (const attachment of attachments) {
    throwIfAborted(options.signal)
    if (attachment.savedDocumentId === undefined) {
      captured.push({ ...attachment, ...(attachment.textSnapshot ? { textSnapshot: parseDocumentTextSnapshot(attachment.textSnapshot) } : {}) })
      continue
    }
    const id = attachment.savedDocumentId
    if (!isSavedDocumentIdentity(id) || !isSavedDocumentAttachmentId(attachment.id, id)) throw new TypeError('invalid_document_attachment_id')
    const value = await read(id, options)
    throwIfAborted(options.signal)
    const snapshot = parseDocumentTextSnapshot(value)
    if (snapshot.documentId !== id) throw new TypeError('document_attachment_identity_mismatch')
    captured.push({ id: attachment.id, type: 'text', uri: '', name: snapshot.title, mimeType: 'text/plain',
      size: new TextEncoder().encode(snapshot.text).length, textSnapshot: snapshot })
  }
  assertCapturedTextAttachments(captured)
  return captured
}

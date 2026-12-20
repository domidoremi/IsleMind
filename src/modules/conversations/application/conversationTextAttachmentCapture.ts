import type { Attachment } from '@/types/chatContracts'
import { isSavedDocumentIdentity, throwIfAborted, type SavedDocumentTextSnapshot } from '@/core'
import {
  CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT,
  createCapturedTextAttachmentValidator,
  isConversationTextAttachment,
  isSavedDocumentAttachmentId,
} from '../domain/conversationTextAttachments'

/** Capture before the accepted-message durability barrier. Failure leaves the entire draft unaccepted. */
export async function captureConversationTextAttachments(attachments: readonly Attachment[],
  read: (id: string, options: { signal?: AbortSignal }) => Promise<SavedDocumentTextSnapshot>,
  options: { signal?: AbortSignal } = {}): Promise<Attachment[]> {
  throwIfAborted(options.signal)
  if (attachments.filter(isConversationTextAttachment).length > CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT) {
    throw new TypeError('too_many_document_attachments')
  }
  const validate = createCapturedTextAttachmentValidator()
  const captured: Attachment[] = []
  for (const attachment of attachments) {
    throwIfAborted(options.signal)
    if (attachment.savedDocumentId === undefined) {
      const snapshot = validate(attachment)
      captured.push({ ...attachment, ...(snapshot ? { textSnapshot: snapshot } : {}) })
      continue
    }
    const id = attachment.savedDocumentId
    if (!isSavedDocumentIdentity(id) || !isSavedDocumentAttachmentId(attachment.id, id)) throw new TypeError('invalid_document_attachment_id')
    const value = await read(id, options)
    throwIfAborted(options.signal)
    const item = { id: attachment.id, type: 'text' as const, uri: '', name: value.title, mimeType: 'text/plain', textSnapshot: value }
    const snapshot = validate(item)
    if (snapshot?.documentId !== id) throw new TypeError('document_attachment_identity_mismatch')
    captured.push({ ...item, size: new TextEncoder().encode(snapshot.text).length, textSnapshot: snapshot })
  }
  return captured
}

import { captureConversationTextAttachments, ConversationTextAttachmentLimitError } from '@/modules/conversations'
import { DOCUMENT_ATTACHMENT_TEXT_LIMIT, DocumentAttachmentError, readSavedDocumentAttachment } from '@/modules/documents'
import type { Attachment } from '@/types/chatContracts'
import { documentLibrary } from './documentLibrary'
import { st } from '@/i18n/service'

export async function prepareConversationTextAttachments(attachments: readonly Attachment[], options: { signal?: AbortSignal } = {}) {
  try {
    return await captureConversationTextAttachments(attachments, (id, readOptions) => readSavedDocumentAttachment(documentLibrary, id, readOptions), options)
  } catch (error) {
    if (options.signal?.aborted || error instanceof ConversationTextAttachmentLimitError) throw error
    if (!(error instanceof DocumentAttachmentError)) throw new Error(st('chat.savedDocuments.captureFailed'))
    const key = error.reason === 'missing' ? 'chat.savedDocuments.missing' : error.reason === 'empty' ? 'chat.savedDocuments.emptyBody'
      : error.reason === 'too-large' ? 'chat.savedDocuments.tooLarge' : 'chat.savedDocuments.readFailed'
    throw new DocumentAttachmentError(error.reason, error.documentId, st(key, { count: DOCUMENT_ATTACHMENT_TEXT_LIMIT }), { cause: error })
  }
}

import type { ConversationComposerDraftDocument } from '@/modules/conversations'
import type { Attachment } from '@/types/chatContracts'

function draftDocumentId(item: Attachment): string | undefined {
  return item.textSnapshot ? undefined : item.savedDocumentId
}

export function draftDocumentSelections(attachments: readonly Attachment[]): ConversationComposerDraftDocument[] {
  return attachments.flatMap(item => {
    const documentId = draftDocumentId(item)
    return documentId ? [{ id: item.id, documentId, name: item.name }] : []
  })
}

export function restoreDraftDocumentSelections(documents: readonly ConversationComposerDraftDocument[] = []): Attachment[] {
  return documents.map(item => ({ id: item.id, savedDocumentId: item.documentId, name: item.name,
    type: 'text', uri: '', mimeType: 'text/plain', size: 0 }))
}

export function isTemporaryDraftAttachment(item: Attachment): boolean {
  return !draftDocumentId(item)
}

export function hasTemporaryDraftAttachments(attachments: readonly Attachment[]): boolean {
  return attachments.some(isTemporaryDraftAttachment)
}

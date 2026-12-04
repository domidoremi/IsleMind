/** Document identities are bounded in UTF-16 code units and preserved verbatim. */
export const SAVED_DOCUMENT_IDENTITY_LIMIT = 512

export function isSavedDocumentIdentity(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= SAVED_DOCUMENT_IDENTITY_LIMIT
}

/** Immutable text crossing Documents capture, Conversation history and request planning. */
export interface SavedDocumentTextSnapshot {
  schema: 'islemind.document-attachment.v1'
  documentId: string
  revision: string
  title: string
  text: string
  updatedAt: number
}

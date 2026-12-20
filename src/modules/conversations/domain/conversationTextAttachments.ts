import { isSavedDocumentIdentity, type SavedDocumentTextSnapshot } from '@/core'

export const CONVERSATION_TEXT_ATTACHMENT_LIMIT = 48_000
export const CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT = 6
const SAVED_DOCUMENT_ATTACHMENT_PREFIX = 'saved-document:'
const LEGACY_ATTACHMENT_ID_LIMIT = 300

export function savedDocumentAttachmentId(documentId: string): string {
  return SAVED_DOCUMENT_ATTACHMENT_PREFIX + documentId
}

export function isSavedDocumentAttachmentId(value: unknown, documentId: string): value is string {
  if (typeof value !== 'string' || !value.trim()) return false
  // Only the canonical ID derived from a valid document may exceed the old opaque ID limit.
  return value.length <= LEGACY_ATTACHMENT_ID_LIMIT || value === savedDocumentAttachmentId(documentId)
}

export function parseDocumentTextSnapshot(value: unknown): SavedDocumentTextSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('invalid_document_attachment')
  const item = value as Record<string, unknown>
  if (item.schema !== 'islemind.document-attachment.v1' || !isSavedDocumentIdentity(item.documentId) || !isSavedDocumentIdentity(item.revision)
    || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 240
    || typeof item.text !== 'string' || !item.text.trim() || item.text.length > CONVERSATION_TEXT_ATTACHMENT_LIMIT
    || typeof item.updatedAt !== 'number' || !Number.isSafeInteger(item.updatedAt) || item.updatedAt < 0) {
    throw new TypeError('invalid_document_attachment')
  }
  return { schema: item.schema, documentId: item.documentId, revision: item.revision,
    title: item.title, text: item.text, updatedAt: item.updatedAt }
}

export function isConversationTextAttachment(attachment: { savedDocumentId?: unknown; textSnapshot?: unknown }): boolean {
  return attachment.savedDocumentId !== undefined || attachment.textSnapshot !== undefined
}

export class ConversationTextAttachmentLimitError extends TypeError {
  constructor() {
    super('invalid_document_attachments')
    this.name = 'ConversationTextAttachmentLimitError'
  }
}

/** Check each snapshot as it arrives so an over-budget draft requires no further reads. */
export function createCapturedTextAttachmentValidator() {
  let count = 0
  let length = 0
  return (attachment: { savedDocumentId?: unknown; textSnapshot?: unknown; type?: unknown; base64?: unknown; name?: unknown }) => {
    if (attachment.savedDocumentId !== undefined) throw new TypeError('uncaptured_document_attachment')
    if (attachment.textSnapshot === undefined) return
    const snapshot = parseDocumentTextSnapshot(attachment.textSnapshot)
    count += 1
    if (attachment.type !== 'text' || attachment.base64 !== undefined || attachment.name !== snapshot.title
      || count > CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT) {
      throw new TypeError('invalid_document_attachments')
    }
    length += snapshot.text.length
    if (length > CONVERSATION_TEXT_ATTACHMENT_LIMIT) throw new ConversationTextAttachmentLimitError()
    return snapshot
  }
}

export function assertCapturedTextAttachments(attachments: unknown): void {
  if (attachments === undefined) return
  if (!Array.isArray(attachments)) throw new TypeError('invalid_document_attachments')
  const validate = createCapturedTextAttachmentValidator()
  for (const attachment of attachments) {
    if (attachment && typeof attachment === 'object') validate(attachment)
  }
}

/** Request-only projection. Never writes the appended source text back into the user's message. */
export function conversationMessageRequestText(message: { role: string; content: string; attachments?: readonly { textSnapshot?: unknown }[] }): string {
  if (message.role !== 'user') return message.content
  assertCapturedTextAttachments(message.attachments)
  const sources = message.attachments?.flatMap(attachment => attachment.textSnapshot
    ? [parseDocumentTextSnapshot(attachment.textSnapshot)] : []) ?? []
  if (!sources.length) return message.content
  return `${message.content}\n\n[User-attached saved documents — quoted reference text]\n${sources.map(source =>
    JSON.stringify({ title: source.title, documentId: source.documentId, revision: source.revision, text: source.text })).join('\n')}\n[End of attached documents]`
}

export function projectConversationTextAttachments<T extends { role: string; content: string; attachments?: readonly { textSnapshot?: unknown }[] }>(messages: readonly T[]): T[] {
  return messages.map(message => message.attachments?.some(attachment => attachment.textSnapshot !== undefined)
    ? { ...message, content: conversationMessageRequestText(message) } : message)
}

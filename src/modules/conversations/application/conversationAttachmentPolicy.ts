import type { Attachment } from '@/types/chatContracts'
import { assertCapturedTextAttachments, parseDocumentTextSnapshot } from '../domain/conversationTextAttachments'

export function attachmentHasPayload(
  attachment: Attachment | null | undefined,
): attachment is Attachment & { base64: string } {
  return typeof attachment?.base64 === 'string' && attachment.base64.length > 0
}

export function filterSendableAttachments(
  attachments: Attachment[] | undefined,
): Attachment[] {
  return (attachments ?? []).filter(attachmentHasPayload)
}

function sanitizeAttachmentForPersistence(attachment: Attachment): Attachment {
  return {
    ...attachment,
    uri: isPersistableAttachmentUri(attachment.uri) ? attachment.uri : '',
    base64: undefined,
    ...(attachment.textSnapshot ? { textSnapshot: parseDocumentTextSnapshot(attachment.textSnapshot) } : {}),
  }
}

export function sanitizeAttachmentsForPersistence(
  attachments: Attachment[] | undefined,
): Attachment[] | undefined {
  if (!attachments?.length) return undefined
  assertCapturedTextAttachments(attachments)
  return attachments.map(sanitizeAttachmentForPersistence)
}

function isPersistableAttachmentUri(uri: string | undefined): boolean {
  if (!uri) return false
  try {
    const parsed = new URL(uri)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

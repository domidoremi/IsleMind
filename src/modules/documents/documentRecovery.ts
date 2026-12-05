import { SAVED_DOCUMENT_IDENTITY_LIMIT } from '@/core'
import { DOCUMENT_TITLE_LIMIT, parseDocumentDraft, parseSavedDocument, type DocumentRecoveryContent } from './document'

export class DocumentRecoveryConflictError extends Error {
  constructor() { super('The document recovery record changed.'); this.name = 'DocumentRecoveryConflictError' }
}

export function documentRecoveryKey({ id, conversationId, messageId }: { id?: string; conversationId?: string; messageId?: string }): string {
  // The source parameters can survive a save so Back still returns to the chat.
  return JSON.stringify(id === undefined ? [null, conversationId ?? null, messageId ?? null] : [id, null, null])
}

export function parseDocumentRecoveryKey(key: string): readonly (string | null)[] {
  const value: unknown = JSON.parse(key)
  if (!Array.isArray(value) || value.length !== 3 || value.some(part => part !== null
    && (typeof part !== 'string' || !part.trim() || part.length > SAVED_DOCUMENT_IDENTITY_LIMIT))
    || (value[0] !== null && (value[1] !== null || value[2] !== null))
    || JSON.stringify(value) !== key) throw new TypeError('Invalid document recovery scope.')
  return value
}

export const DOCUMENT_RECOVERY_SCHEMA = 'islemind.document-recovery.v1' as const

export function parseDocumentRecoveryContent(value: unknown, key: string): DocumentRecoveryContent {
  const [id] = parseDocumentRecoveryKey(key)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid document recovery record.')
  const data = value as Record<string, unknown>
  if (data.schema !== DOCUMENT_RECOVERY_SCHEMA) throw new TypeError('Unsupported document recovery record.')
  const saved = data.saved === null ? null : parseSavedDocument(data.saved)
  if ((saved?.id ?? null) !== id) throw new TypeError('Mismatched document recovery owner.')
  const initialDraft = parseDocumentDraft(data.initialDraft)
  const rawDraft = data.draft as Record<string, unknown> | null
  // A temporarily empty title is a valid edit, although it cannot be saved to the library.
  if (!rawDraft || typeof rawDraft.title !== 'string' || rawDraft.title.length > DOCUMENT_TITLE_LIMIT) throw new TypeError('Invalid document recovery title.')
  const draft = { ...parseDocumentDraft({ ...rawDraft, title: 'Recovery' }), title: rawDraft.title }
  const baseline = saved ?? initialDraft
  if (JSON.stringify(draft.reviewContext) === JSON.stringify(baseline.reviewContext)) draft.reviewContext = baseline.reviewContext
  return { draft, saved, initialDraft }
}

export function documentRecoveryRecord(content: DocumentRecoveryContent, key: string) {
  return { schema: DOCUMENT_RECOVERY_SCHEMA, ...parseDocumentRecoveryContent({ schema: DOCUMENT_RECOVERY_SCHEMA, ...content }, key) }
}

export function encodeDocumentRecoveryContent(content: DocumentRecoveryContent, key: string): string {
  return JSON.stringify(documentRecoveryRecord(content, key))
}

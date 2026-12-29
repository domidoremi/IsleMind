import type { Attachment } from '@/types/chatContracts'

export type ComposerDraftKey = string | number

/** A queued draft has left the editor without committing a user message. */
export type ComposerSendResult = false | 'queued' | 'steered' | void

export interface ComposerExternalSubmission {
  readonly content: string
  isCurrent(): boolean
  onSettled(accepted: boolean): void
}

const admittedExternalSubmissions = new WeakSet<ComposerExternalSubmission>()

export type ComposerInitialDraftDecision =
  | { kind: 'ignore' }
  | { kind: 'preserve-current' }
  | {
    kind: 'apply'
    draftKey: ComposerDraftKey
    content: string
    attachments: Attachment[]
  }

export interface BlockedComposerDraftRecovery {
  content: string
  attachments: Attachment[]
  restoreIfEmpty: true
}

export function resolveComposerInitialDraft(input: {
  initialDraft?: string
  initialDraftKey?: ComposerDraftKey
  initialAttachments?: Attachment[]
  consumedDraftKey?: ComposerDraftKey
  restoreInitialDraftIfEmpty: boolean
  currentContent: string
  currentAttachmentCount: number
}): ComposerInitialDraftDecision {
  const content = input.initialDraft ?? ''
  const attachments = input.initialAttachments ?? []
  if (!content.trim() && attachments.length === 0) return { kind: 'ignore' }

  const draftKey = input.initialDraftKey
    ?? [content, ...attachments.map((attachment) => `${attachment.id}:${attachment.uri}`)].join('|')
  if (input.consumedDraftKey === draftKey) return { kind: 'ignore' }
  if (input.restoreInitialDraftIfEmpty && (input.currentContent.trim() || input.currentAttachmentCount > 0)) {
    return { kind: 'preserve-current' }
  }

  return { kind: 'apply', draftKey, content, attachments }
}

export function resolveAppliedInitialDraftKeyAfterSuccessfulSend(
  appliedInitialDraftKey: ComposerDraftKey | undefined,
  currentInitialDraftKey: ComposerDraftKey | undefined,
): ComposerDraftKey | undefined {
  return currentInitialDraftKey !== undefined && appliedInitialDraftKey === currentInitialDraftKey
    ? undefined
    : appliedInitialDraftKey
}

export function resolveBlockedComposerDraftRecovery(
  content: string,
  attachments: Attachment[],
): BlockedComposerDraftRecovery | null {
  if (!content.trim() && attachments.length === 0) return null
  return {
    content,
    attachments: [...attachments],
    restoreIfEmpty: true,
  }
}

export function restoreRejectedComposerText(currentContent: string, sentContent: string): string {
  return currentContent ? currentContent : sentContent
}

export function restoreRejectedComposerAttachments(
  currentAttachments: Attachment[],
  sentAttachments: Attachment[],
): Attachment[] {
  if (!currentAttachments.length) return sentAttachments
  if (!sentAttachments.length) return currentAttachments
  const currentIds = new Set(currentAttachments.map(item => item.id))
  return [...sentAttachments.filter(item => !currentIds.has(item.id)), ...currentAttachments]
}

export function admitComposerExternalSubmission(
  submission: ComposerExternalSubmission | undefined,
  canSend: boolean,
): ComposerExternalSubmission | undefined {
  if (!submission || !canSend || admittedExternalSubmissions.has(submission) || !submission.isCurrent()) return undefined
  // A retained dock can remount its editor while this submission is still running.
  admittedExternalSubmissions.add(submission)
  return submission
}

export type ComposerDraftPresence = 'loading' | 'empty' | 'draft'

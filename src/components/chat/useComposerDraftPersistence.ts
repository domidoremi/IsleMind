import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react'
import { AppState, Platform } from 'react-native'

import {
  loadConversationComposerDraft,
  loadDeferredConversationComposerDraft,
  promoteDeferredConversationComposerDraft,
  getConversationComposerDraftResetStatus,
  prepareConversationDraftRetirement,
  subscribeConversationDraftAcceptance,
  subscribeConversationComposerDraftReset,
  subscribeConversationComposerDraftResetStatus,
  subscribeDeferredConversationComposerDrafts,
  removeConversationComposerDraft,
  saveConversationComposerDraft,
  registerConversationDraftAppender,
  readConversationDraftRecovery,
  saveDetachedConversationDraft,
  retainConversationDraftRecovery,
  removeConversationDraftRecovery,
  settleConversationDraftRecovery,
  claimConversationDocumentDraftSend,
  isConversationDocumentDraftSending,
  subscribeConversationDocumentDraftSends,
  type ConversationDraftRecovery,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'
import { subscribeConversationEditorInvalidation, subscribeConversationRecordRemoval } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import {
  appendConversationDraftText, joinConversationDraftText, CONVERSATION_COMPOSER_SUBMISSION_ID_PREFIX, ConversationComposerDraftConflictError,
  composerDraftConversationId, ConversationComposerDraftWriteGuard, matchesConversationComposerDraftBase, normalizeConversationComposerDraftKey,
} from '@/modules/conversations'
import type { Attachment } from '@/types/chatContracts'
import {
  draftDocumentSelections,
  hasTemporaryDraftAttachments,
  isTemporaryDraftAttachment,
  restoreDraftDocumentSelections,
} from '@/presentation/features/conversations/conversationDraftDocuments'
import { appendComposerVoiceTranscript } from './composerVoiceState'

export const COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS = 450

let draftSubmissionSequence = 0

function createDraftSubmissionId(): string {
  const identity = globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(36)}-${++draftSubmissionSequence}-${Math.random().toString(36).slice(2)}`
  return CONVERSATION_COMPOSER_SUBMISSION_ID_PREFIX + identity
}

interface UseComposerDraftPersistenceOptions {
  persistenceKey?: string
  content: string
  attachments: Attachment[]
  sending: boolean
  setContent: Dispatch<SetStateAction<string>>
  setAttachments: Dispatch<SetStateAction<Attachment[]>>
}

interface ComposerDraftPersistenceState {
  ready: boolean
  documentSendPending: boolean
  claimDocumentSend(content: string, attachments: Attachment[]): (() => void) | null | undefined
  resetPending: boolean
  restoreFailed: boolean
  documentSaveFailed: boolean
  webDraftSaveFailed: boolean
  webDraftConflict: boolean
  deferredDraftWaiting: boolean
  restoringDeferredDraft: boolean
  pendingDeferredRestore(): Promise<void> | undefined
  retryRestore(): void
  retryDraftSave(beforeClearingWebSaveIssue?: () => void): void
  captureOwner(): () => boolean
  captureUnchangedDraft(): () => boolean
  captureOwnerSignal(): AbortSignal
  readCurrentContent(): string
  setCurrentContent(update: SetStateAction<string>): void
  appendTranscript(transcript: string): void
  hasPendingAppend(): boolean
  rebasePendingAppend(nativeText: string): { previousNativeText: string; text: string; baseText: string } | undefined
  readCurrentAttachments(): Attachment[]
  setCurrentAttachments(update: SetStateAction<Attachment[]>): void
  markChanged(nextContent?: string): void
  markAttachmentsChanged(temporaryOnly?: boolean): void
  flush(content: string, attachments: Attachment[]): Promise<void>
  flushDocumentEdit(content: string, attachments: Attachment[]): Promise<void>
  beginSubmission(content: string, attachments: Attachment[], retainInEditor?: boolean): {
    id: string
    saved: Promise<boolean>
    hasLaterEdit(): boolean
    retire: (reason?: 'queued') => Promise<void>
    release: () => void
  } | undefined
}

type DraftRestorePhase = 'loading' | 'failed' | 'ready' | 'retired'
type DraftWriteRetry = 'autosave' | 'background' | 'document'
type PendingDraftWrite = { id: symbol; epoch: number; revision: number; retry?: DraftWriteRetry; detached?: boolean }
const rejectedWebDrafts = new WeakMap<ConversationComposerDraftWriteGuard, string>()

function webDraftSnapshot(content: string, attachments: Attachment[]) {
  return JSON.stringify([content, draftDocumentSelections(attachments)])
}

function documentDraftSendSnapshot(content: string, attachments: Attachment[]) {
  return attachments.some(item => item.savedDocumentId !== undefined)
    ? JSON.stringify([content, attachments.map(item => [item.id, item.savedDocumentId])]) : undefined
}

export function useComposerDraftPersistence({
  persistenceKey: rawPersistenceKey,
  content,
  attachments,
  sending,
  setContent,
  setAttachments,
}: UseComposerDraftPersistenceOptions): ComposerDraftPersistenceState {
  const persistenceKey = normalizeConversationComposerDraftKey(rawPersistenceKey) ?? undefined
  const resetStatus = useSyncExternalStore(subscribeConversationComposerDraftResetStatus,
    getConversationComposerDraftResetStatus, getConversationComposerDraftResetStatus)
  const documentSendSnapshot = useMemo(() => documentDraftSendSnapshot(content, attachments), [attachments, content])
  const readDocumentSendPending = useCallback(() => !!persistenceKey && documentSendSnapshot !== undefined
    && isConversationDocumentDraftSending(persistenceKey, documentSendSnapshot), [persistenceKey, documentSendSnapshot])
  const documentSendPending = useSyncExternalStore(subscribeConversationDocumentDraftSends,
    readDocumentSendPending, readDocumentSendPending)
  const claimDocumentSend = (submittedContent: string, submittedAttachments: Attachment[]) => {
    const snapshot = documentDraftSendSnapshot(submittedContent, submittedAttachments)
    return persistenceKey && snapshot !== undefined ? claimConversationDocumentDraftSend(persistenceKey, snapshot) : undefined
  }
  const [restoreState, setRestoreState] = useState<{ key: string; phase: DraftRestorePhase }>()
  const [documentSaveFailedEpoch, setDocumentSaveFailedEpoch] = useState<number>()
  const [webDraftIssue, setWebDraftIssue] = useState<{ epoch: number; kind: 'failed' | 'conflict' }>()
  const [deferredState, setDeferredState] = useState<{ key: string; submissionId?: string; failed?: boolean }>()
  const [deferredReadRevision, requestDeferredRead] = useState(0)
  const [promotingKey, setPromotingKey] = useState<string>()
  const promotionRef = useRef<{ key: string; epoch: number; done: Promise<void> } | undefined>(undefined)
  const pendingDeferredRestore = useCallback(() => {
    const promotion = promotionRef.current
    return promotion?.key === activeKeyRef.current && promotion?.epoch === ownerEpochRef.current ? promotion?.done : undefined
  }, [])
  const activeKeyRef = useRef<string | undefined>(undefined)
  const restorePhaseRef = useRef<DraftRestorePhase>('loading')
  const contentRef = useRef(content)
  // Until the next commit, native inputs still edit the text without these additions.
  const pendingAppendRef = useRef<{
    nativeText: string
    content: string
    additions: ((text: string) => string)[]
  }>(undefined)
  const attachmentsRef = useRef(attachments)
  const sendingRef = useRef(sending)
  const changeRevisionRef = useRef(0)
  const ownerEpochRef = useRef(0)
  const ownerAbortControllerRef = useRef<AbortController | undefined>(undefined)
  const restoreAttemptRef = useRef(0)
  // A submitted snapshot (including a recovered copy) is not an ordinary edit.
  const submittedRevisionRef = useRef<number | undefined>(undefined)
  const retainedSubmissionRef = useRef<{ id: string; epoch: number } | undefined>(undefined)
  const restoredSubmissionRef = useRef<{ id: string; revision: number } | undefined>(undefined)
  const dirtyRef = useRef(false)
  const contentEditedRef = useRef(false)
  const attachmentsEditedRef = useRef(false)
  const lastPersistedContentRef = useRef('')
  const lastPersistedDocumentsRef = useRef('[]')
  const durableBaseRef = useRef<ConversationComposerDraftWriteGuard | undefined>(undefined)
  const guardedBaseRef = useRef<ConversationComposerDraftWriteGuard | undefined>(undefined)
  const recoveryConflictEpochRef = useRef<number | undefined>(undefined)
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingWriteRef = useRef<PendingDraftWrite | undefined>(undefined)
  const backgroundFlushEpochRef = useRef<number | undefined>(undefined)
  const androidResumeRef = useRef<{
    epoch: number; active: boolean; failed?: 'draft' | 'documents'; restoreRetriedInBackground: boolean; restoreRetriedOnResume: boolean
  } | undefined>(undefined)
  const [appStateRevision, requestPersistencePass] = useState(0)

  const captureOwner = useCallback(() => {
    const epoch = ownerEpochRef.current
    return () => ownerEpochRef.current === epoch && restorePhaseRef.current !== 'retired'
  }, [])

  const captureUnchangedDraft = useCallback(() => {
    const isCurrent = captureOwner()
    const revision = changeRevisionRef.current
    // Session-only files can change without advancing the persisted revision.
    const files = attachmentsRef.current
    return () => isCurrent() && changeRevisionRef.current === revision && attachmentsRef.current === files
  }, [captureOwner])

  const captureOwnerSignal = useCallback(() => {
    const controller = ownerAbortControllerRef.current ??= new AbortController()
    if (restorePhaseRef.current === 'retired') controller.abort()
    return controller.signal
  }, [])

  const invalidateOwner = useCallback(() => {
    ownerEpochRef.current += 1
    pendingAppendRef.current = undefined
    const controller = ownerAbortControllerRef.current
    ownerAbortControllerRef.current = undefined
    controller?.abort()
  }, [])

  useLayoutEffect(() => { contentRef.current = content }, [content])
  useLayoutEffect(() => {
    if (pendingAppendRef.current?.content === content) pendingAppendRef.current = undefined
  })
  useLayoutEffect(() => { attachmentsRef.current = attachments }, [attachments])
  sendingRef.current = sending

  const readCurrentContent = useCallback(() => contentRef.current, [])
  const setCurrentContent = useCallback((update: SetStateAction<string>) => {
    // Async inserts can share a batch with an excerpt appended by another screen.
    const next = typeof update === 'function' ? update(contentRef.current) : update
    if (pendingAppendRef.current && next !== pendingAppendRef.current.content) pendingAppendRef.current = undefined
    contentRef.current = next
    setContent(next)
  }, [setContent])

  const readCurrentAttachments = useCallback(() => attachmentsRef.current, [])
  const setCurrentAttachments = useCallback((update: SetStateAction<Attachment[]>) => {
    // Send and cleanup can run before React commits the attachment edit.
    const next = typeof update === 'function' ? update(attachmentsRef.current) : update
    attachmentsRef.current = next
    setAttachments(next)
  }, [setAttachments])

  useEffect(() => {
    if (Platform.OS !== 'web') return
    // Unload cannot await the debounce or an async storage write. Ask rather
    // than silently restoring the previous draft after an immediate reload.
    const prevent = (event: BeforeUnloadEvent) => {
      if (!activeKeyRef.current || restorePhaseRef.current === 'retired'
        || (!dirtyRef.current && !hasTemporaryDraftAttachments(attachmentsRef.current))) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', prevent)
    return () => window.removeEventListener('beforeunload', prevent)
  }, [])

  const clearPersistTimer = useCallback(() => {
    if (!persistTimerRef.current) return
    clearTimeout(persistTimerRef.current)
    persistTimerRef.current = null
  }, [])

  const canPersistEditor = useCallback(() => {
    if (restorePhaseRef.current === 'retired' || retainedSubmissionRef.current?.epoch === ownerEpochRef.current) return false
    const submittedRevision = submittedRevisionRef.current
    return submittedRevision === undefined ? !sendingRef.current : submittedRevision !== changeRevisionRef.current
  }, [])

  const retainPendingAttachmentEdits = useCallback((key: string) => {
    const retained = retainedSubmissionRef.current
    if (!retained || retained.epoch !== ownerEpochRef.current || activeKeyRef.current !== key) return
    const recovery = readConversationDraftRecovery(key)
    if (recovery?.submissionId !== retained.id) return
    // Local files may finish picking while the submitted text and document selections are read-only.
    retainConversationDraftRecovery(key, { ...recovery, attachments: [...attachmentsRef.current] })
  }, [])

  const persistSnapshot = useCallback(async (
    key: string,
    nextContent: string,
    nextAttachments: Attachment[],
    options: Pick<ConversationDraftRecovery, 'submissionId' | 'preserveStoredDocuments' | 'warnOnWebUnload'> & {
      retry?: DraftWriteRetry
      beforeClearingWebSaveIssue?: () => void
    } = {},
  ): Promise<boolean> => {
    const { retry, beforeClearingWebSaveIssue, ...draftOptions } = options
    const { submissionId, preserveStoredDocuments } = draftOptions
    const expectedBase = guardedBaseRef.current
    const durableBase = durableBaseRef.current
    // A file-only submission has no durable payload. Compare against the last
    // committed edit even if the user cancels and removes the file before autosave.
    const webClearBase = Platform.OS === 'web' && !expectedBase && submittedRevisionRef.current !== undefined
      && !nextContent.trim() && nextAttachments.every(isTemporaryDraftAttachment) ? durableBase : undefined
    const mayHaveStoredDraft = !!durableBase?.base || !!pendingWriteRef.current
    const trackCommit = Platform.OS === 'android' || (Platform.OS === 'web' && submissionId === undefined)
    const committedBase = trackCommit && !expectedBase ? durableBase : undefined
    const pending = { content: nextContent, attachments: [...nextAttachments], ...draftOptions, writeId: Symbol(),
      base: expectedBase ?? durableBase?.base, requireMatchingBase: expectedBase !== undefined }
    retainConversationDraftRecovery(key, pending)
    const rejectedWebSnapshot = expectedBase && rejectedWebDrafts.get(expectedBase)
    // Returning to the old storage value does not make a rejected edit current again.
    if (rejectedWebSnapshot !== undefined && submissionId === undefined
      && rejectedWebSnapshot === webDraftSnapshot(nextContent, nextAttachments)) return false
    // A departing editor can leave a process-only copy in case deletion fails.
    if (getConversationComposerDraftResetStatus().pending) return false
    const write: PendingDraftWrite = { id: pending.writeId, epoch: ownerEpochRef.current, revision: changeRevisionRef.current, retry }
    pendingWriteRef.current = write
    const isCurrentWrite = () => pendingWriteRef.current === write && ownerEpochRef.current === write.epoch
      && activeKeyRef.current === key && changeRevisionRef.current === write.revision
    const documents = preserveStoredDocuments ? undefined : draftDocumentSelections(nextAttachments)
    const clearDocumentSelections = attachmentsEditedRef.current || lastPersistedDocumentsRef.current !== '[]'
    let retryBase: ConversationComposerDraftWriteGuard | undefined
    let clearWebSaveIssue = false
    try {
      const save = async (base = expectedBase) => {
        if (webClearBase) {
          // Never tag a document merged from another tab with this file's submission ID.
          if (mayHaveStoredDraft) await saveConversationComposerDraft(key, nextContent,
            clearDocumentSelections ? [] : undefined, undefined, base ?? webClearBase)
        } else if (base || committedBase || documents === undefined || nextContent.trim() || documents.length) {
          await saveConversationComposerDraft(key, nextContent, documents, submissionId, base, committedBase)
        } else if (submissionId === undefined) await removeConversationComposerDraft(key)
      }
      await save().catch((error) => {
        // A different draft is not ours to clear, and need not block sending a temporary file.
        if (webClearBase && error instanceof ConversationComposerDraftConflictError) return
        if (error instanceof ConversationComposerDraftConflictError || getConversationComposerDraftResetStatus().pending) throw error
        const stillEditing = write.retry && isCurrentWrite() && persistTimerRef.current === null && canPersistEditor()
        const detached = write.detached && readConversationDraftRecovery(key)?.writeId === write.id
        if (!stillEditing && !detached) throw error
        if (Platform.OS === 'web' && !expectedBase) {
          // Another tab can commit between the failed write and its retry.
          const base = (stillEditing ? durableBaseRef.current : durableBase)?.base
          if (base === undefined) throw error
          retryBase = new ConversationComposerDraftWriteGuard(base)
        }
        return save(retryBase ?? expectedBase)
      })
      if (ownerEpochRef.current === write.epoch && activeKeyRef.current === key) {
        if (retryBase ?? expectedBase) durableBaseRef.current = retryBase ?? expectedBase
        else if (!committedBase && !webClearBase) {
          const selections = documents ?? durableBaseRef.current?.base?.documents
          durableBaseRef.current = new ConversationComposerDraftWriteGuard(nextContent.trim() || selections?.length
            ? { content: nextContent, documents: selections, submissionId } : null)
        }
        if (pendingWriteRef.current === write && guardedBaseRef.current === expectedBase) guardedBaseRef.current = undefined
      }
      settleConversationDraftRecovery(key, pending)
      if (Platform.OS === 'android' && isCurrentWrite()) setDocumentSaveFailedEpoch(undefined)
      clearWebSaveIssue = Platform.OS === 'web' && isCurrentWrite()
        && webDraftSnapshot(nextContent, nextAttachments) === webDraftSnapshot(contentRef.current, attachmentsRef.current)
    } catch (error) {
      if (error instanceof ConversationComposerDraftConflictError) {
        const webConflictBase = Platform.OS === 'web' ? retryBase ?? expectedBase : undefined
        if (webConflictBase) {
          // Keep the local edit visible. A genuinely new edit still has to pass the storage guard.
          rejectedWebDrafts.set(webConflictBase, webDraftSnapshot(nextContent, nextAttachments))
          if (isCurrentWrite()) {
            guardedBaseRef.current = webConflictBase
            setWebDraftIssue({ epoch: write.epoch, kind: 'conflict' })
          }
          const recovery = readConversationDraftRecovery(key)
          if (recovery?.writeId === write.id) {
            retainConversationDraftRecovery(key, { ...recovery, base: webConflictBase, requireMatchingBase: true })
          }
          return false
        }
        settleConversationDraftRecovery(key, pending, true)
        if (ownerEpochRef.current === write.epoch && activeKeyRef.current === key) {
          recoveryConflictEpochRef.current = write.epoch
          requestPersistencePass(revision => revision + 1)
        }
        return false
      }
      if (Platform.OS === 'web' && submissionId === undefined) {
        const current = isCurrentWrite()
        const base = (current ? durableBaseRef.current : durableBase)?.base
        const failedBase = retryBase ?? expectedBase ?? (base === undefined ? undefined : new ConversationComposerDraftWriteGuard(base))
        if (current && canPersistEditor() && !getConversationComposerDraftResetStatus().pending) {
          guardedBaseRef.current = failedBase
          setWebDraftIssue({ epoch: write.epoch, kind: 'failed' })
        }
        const recovery = readConversationDraftRecovery(key)
        if (failedBase && recovery?.writeId === write.id) {
          // A later lifecycle event or editor must compare against the last saved draft.
          retainConversationDraftRecovery(key, { ...recovery, base: failedBase, requireMatchingBase: true })
        }
      }
      if (isCurrentWrite() && persistTimerRef.current === null && canPersistEditor() && !getConversationComposerDraftResetStatus().pending) {
        // An older write can commit to storage without acknowledging the current editor revision.
        const unsavedDocuments = documents !== undefined && JSON.stringify(documents) !== JSON.stringify(durableBaseRef.current?.base?.documents ?? [])
        if (Platform.OS === 'android' && unsavedDocuments && write.retry !== 'document') setDocumentSaveFailedEpoch(write.epoch)
        const resume = androidResumeRef.current
        if (write.retry === 'background' && resume?.epoch === write.epoch) {
          // The native write may fail on either side of the foreground event.
          resume.failed = attachmentsEditedRef.current && unsavedDocuments ? 'documents' : 'draft'
          if (resume.active) requestPersistencePass(revision => revision + 1)
        } else if (write.retry === 'document') {
          // The explicit write displaced the normal autosave; restore it on failure.
          requestPersistencePass(revision => revision + 1)
        }
      }
      return false
    } finally {
      if (pendingWriteRef.current === write) pendingWriteRef.current = undefined
    }
    if (clearWebSaveIssue) {
      beforeClearingWebSaveIssue?.()
      setWebDraftIssue(issue => issue?.epoch === write.epoch ? undefined : issue)
    }
    return true
  }, [canPersistEditor])

  const markChanged = useCallback((nextContent?: string) => {
    // An editor can leave in the same batch as a native text change.
    if (nextContent !== undefined) contentRef.current = nextContent
    changeRevisionRef.current += 1
    dirtyRef.current = true
    contentEditedRef.current = true
  }, [])

  const markAttachmentsChanged = useCallback((temporaryOnly = false) => {
    if (restorePhaseRef.current !== 'ready') attachmentsEditedRef.current = true
    // Temporary files are session-only. An ordinary temporary-file edit cannot
    // make the last loaded text and document selections authoritative again.
    if (temporaryOnly && submittedRevisionRef.current !== changeRevisionRef.current) return
    changeRevisionRef.current += 1
    dirtyRef.current = true
    if (!temporaryOnly) attachmentsEditedRef.current = true
  }, [])

  const appendContent = useCallback((next: string, append: (text: string) => string) => {
    const current = contentRef.current
    if (next === current) return
    const pending = pendingAppendRef.current
    if (pending?.content === current) {
      pending.additions.push(append)
      pending.content = next
    } else {
      pendingAppendRef.current = { nativeText: current, content: next, additions: [append] }
    }
    markChanged(next)
    setContent(next)
  }, [markChanged, setContent])

  const appendTranscript = useCallback((transcript: string) => {
    const append = (text: string) => appendComposerVoiceTranscript(text, transcript)
    appendContent(append(contentRef.current), append)
  }, [appendContent])

  function hasPendingAppend() {
    return pendingAppendRef.current?.content === contentRef.current
  }

  function rebasePendingAppend(nativeText: string) {
    const pending = pendingAppendRef.current
    if (!pending || pending.content !== contentRef.current) return
    const previousNativeText = pending.nativeText
    const baseText = pending.content
    pending.nativeText = nativeText
    pending.content = pending.additions.reduce((text, append) => append(text), nativeText)
    return { previousNativeText, text: pending.content, baseText }
  }

  useEffect(() => {
    if (!persistenceKey) return
    return registerConversationDraftAppender(persistenceKey, addition => {
      if (sendingRef.current || pendingDeferredRestore() || activeKeyRef.current !== persistenceKey || restorePhaseRef.current !== 'ready') throw new Error('draft_owner_busy')
      const next = appendConversationDraftText(contentRef.current, addition)
      appendContent(next, text => joinConversationDraftText(text, addition))
    })
  }, [persistenceKey, appendContent, pendingDeferredRestore])

  const shouldPreserveStoredDocuments = useCallback((documentsSignature: string) => (
    !attachmentsEditedRef.current && submittedRevisionRef.current === undefined
    && documentsSignature === lastPersistedDocumentsRef.current
  ), [])

  const flush = useCallback(async (
    nextContent: string,
    nextAttachments: Attachment[],
    retry?: DraftWriteRetry,
    beforeClearingWebSaveIssue?: () => void,
  ): Promise<void> => {
    const key = activeKeyRef.current
    if (!key || restorePhaseRef.current !== 'ready') return
    clearPersistTimer()
    const epoch = ownerEpochRef.current
    const revision = changeRevisionRef.current
    const documentsSignature = JSON.stringify(draftDocumentSelections(nextAttachments))
    const saved = await persistSnapshot(key, nextContent, nextAttachments, {
      preserveStoredDocuments: shouldPreserveStoredDocuments(documentsSignature), retry, beforeClearingWebSaveIssue,
    })
    if (!saved || activeKeyRef.current !== key || ownerEpochRef.current !== epoch
      || changeRevisionRef.current !== revision || contentRef.current !== nextContent
      || JSON.stringify(draftDocumentSelections(attachmentsRef.current)) !== documentsSignature) return
    dirtyRef.current = false
    contentEditedRef.current = false
    attachmentsEditedRef.current = false
    lastPersistedContentRef.current = nextContent
    lastPersistedDocumentsRef.current = documentsSignature
  }, [clearPersistTimer, persistSnapshot, shouldPreserveStoredDocuments])

  const flushDocumentEdit = useCallback((nextContent: string, nextAttachments: Attachment[]) => {
    if (!canPersistEditor()) return Promise.resolve()
    if (Platform.OS !== 'android' && Platform.OS !== 'web') return flush(nextContent, nextAttachments)
    // Retry the explicit edit without waiting for the typing timer. Edits that
    // commit after the background pass can also be recovered on resume.
    const resume = androidResumeRef.current
    return flush(nextContent, nextAttachments, resume?.epoch === ownerEpochRef.current && !resume.active ? 'background' : 'document')
  }, [canPersistEditor, flush])

  const retryDraftSave = useCallback((beforeClearingWebSaveIssue?: () => void) => {
    const epoch = ownerEpochRef.current
    const pending = pendingWriteRef.current
    const failed = documentSaveFailedEpoch === epoch || (webDraftIssue?.epoch === epoch && webDraftIssue.kind === 'failed')
    if (!failed || !dirtyRef.current || !canPersistEditor() || pendingDeferredRestore() || getConversationComposerDraftResetStatus().pending
      || (pending?.epoch === epoch && pending.revision === changeRevisionRef.current)) return
    void flush(contentRef.current, attachmentsRef.current, undefined, beforeClearingWebSaveIssue)
  }, [canPersistEditor, documentSaveFailedEpoch, flush, pendingDeferredRestore, webDraftIssue])

  const beginSubmission = useCallback((nextContent: string, nextAttachments: Attachment[], retainInEditor = false) => {
    const key = activeKeyRef.current
    if (!key || restorePhaseRef.current !== 'ready' || getConversationComposerDraftResetStatus().pending) return undefined
    const epoch = ownerEpochRef.current
    const revision = ++changeRevisionRef.current
    const submissionId = createDraftSubmissionId()
    const retire = prepareConversationDraftRetirement(key, submissionId)
    submittedRevisionRef.current = revision
    if (retainInEditor) retainedSubmissionRef.current = { id: submissionId, epoch }
    restoredSubmissionRef.current = undefined
    clearPersistTimer()
    const saved = persistSnapshot(key, nextContent, nextAttachments, {
      submissionId,
      // The editor may unmount before the first write finishes. Settlement drops the warning for saved text.
      warnOnWebUnload: Platform.OS === 'web',
    })
    const retireSubmittedDraft = async (reason?: 'queued') => {
      if (activeKeyRef.current === key && ownerEpochRef.current === epoch && changeRevisionRef.current === revision) {
        // Disarm ordinary autosave before the optimistic blank editor leaves sending state.
        lastPersistedContentRef.current = ''
        lastPersistedDocumentsRef.current = '[]'
        dirtyRef.current = false
        contentEditedRef.current = false
        attachmentsEditedRef.current = false
      }
      if (retainInEditor) {
        const recovery = readConversationDraftRecovery(key)
        if (recovery?.submissionId === submissionId) {
          // Keep only later files in session recovery, including after the editor unmounts.
          const remaining = recovery.attachments.filter(item => !nextAttachments.includes(item))
          if (remaining.length) retainConversationDraftRecovery(key, { attachments: remaining })
        }
      }
      await retire(reason)
    }
    return {
      id: submissionId,
      saved,
      hasLaterEdit: () => changeRevisionRef.current !== revision,
      retire: retireSubmittedDraft,
      release: () => {
        if (retainedSubmissionRef.current?.id === submissionId) retainedSubmissionRef.current = undefined
      },
    }
  }, [clearPersistTimer, persistSnapshot])

  const markBackgroundFlush = useCallback(() => {
    const epoch = ownerEpochRef.current
    const resume = androidResumeRef.current
    if (Platform.OS === 'android' && (resume?.epoch !== epoch || resume.active)) {
      androidResumeRef.current = { epoch, active: false,
        restoreRetriedInBackground: false, restoreRetriedOnResume: false }
    }
    backgroundFlushEpochRef.current = epoch
  }, [])

  useEffect(() => {
    if (!persistenceKey) return
    const subscription = AppState.addEventListener('change', state => {
      if (activeKeyRef.current !== persistenceKey
        || (Platform.OS !== 'android' && getConversationComposerDraftResetStatus().pending)) return
      const epoch = ownerEpochRef.current
      if (Platform.OS === 'android' && state === 'active') {
        const resume = androidResumeRef.current
        if (resume?.epoch === epoch) {
          const restoreFailedOnResume = !resume.active && backgroundFlushEpochRef.current === epoch
            && restorePhaseRef.current === 'failed' && !resume.restoreRetriedOnResume
          resume.active = true
          if (resume.failed || restoreFailedOnResume) requestPersistencePass(revision => revision + 1)
        }
        return
      }
      if (state !== 'inactive' && state !== 'background') return
      // A text or attachment update can be batched with AppState. Flush after it commits.
      markBackgroundFlush()
      requestPersistencePass(revision => revision + 1)
    })
    return () => subscription?.remove()
  }, [markBackgroundFlush, persistenceKey])

  const updateRestorePhase = useCallback((key: string, phase: DraftRestorePhase) => {
    restorePhaseRef.current = phase
    setRestoreState(previous => previous?.key === key && previous.phase === phase ? previous : { key, phase })
  }, [])

  const restore = useCallback(async (key: string) => {
    if (restorePhaseRef.current === 'retired') return
    const epoch = ownerEpochRef.current
    const attempt = ++restoreAttemptRef.current
    updateRestorePhase(key, 'loading')
    let record: Awaited<ReturnType<typeof loadConversationComposerDraft>> | undefined
    try {
      record = await loadConversationComposerDraft(key)
    } catch {
      // A failed read is different from an empty draft: unknown selections are not sendable.
    }
    if (activeKeyRef.current !== key || ownerEpochRef.current !== epoch || restoreAttemptRef.current !== attempt) return

    let recovery = readConversationDraftRecovery(key)
    const recoveryBase = recovery?.base instanceof ConversationComposerDraftWriteGuard ? recovery.base.base : recovery?.base
    if (recovery?.requireMatchingBase) {
      const rejectedWebRecovery = recovery.base instanceof ConversationComposerDraftWriteGuard && rejectedWebDrafts.has(recovery.base)
      if (rejectedWebRecovery) {
        // Restore the saved draft (or clear), plus session-local files, without replaying the rejected edit.
        settleConversationDraftRecovery(key, recovery, true)
        recovery = readConversationDraftRecovery(key)
      } else if (record === undefined) {
        // A failed read does not authorize exposing or retrying an unverified edit.
        recovery = { attachments: recovery.attachments.filter(isTemporaryDraftAttachment) }
      } else if (recoveryBase === undefined || !matchesConversationComposerDraftBase(record, recoveryBase)) {
        settleConversationDraftRecovery(key, recovery, true)
        recovery = readConversationDraftRecovery(key)
      }
    }
    const recoveredAttachments = recovery?.attachments ?? []
    const pendingCompleteDraft = recovery?.content !== undefined && !recovery.preserveStoredDocuments
    const readFailed = record === undefined
    const storedDocuments = JSON.stringify(record?.documents ?? [])
    const localEdit = contentEditedRef.current || attachmentsEditedRef.current
    const submissionId = recovery?.content !== undefined ? recovery.submissionId : record?.submissionId ?? recovery?.submissionId
    if (!localEdit && submissionId !== undefined) {
      submittedRevisionRef.current = changeRevisionRef.current
      restoredSubmissionRef.current = { id: submissionId, revision: changeRevisionRef.current }
    }
    let nextAttachments = readFailed || pendingCompleteDraft
      || JSON.stringify(draftDocumentSelections(recoveredAttachments)) === storedDocuments
      ? recoveredAttachments
      : [...restoreDraftDocumentSelections(record?.documents), ...recoveredAttachments.filter(isTemporaryDraftAttachment)]
    if (attachmentsEditedRef.current) {
      // Only temporary files can be changed while saved document selections are unknown.
      nextAttachments = [
        ...nextAttachments.filter(item => !isTemporaryDraftAttachment(item)),
        ...attachmentsRef.current.filter(isTemporaryDraftAttachment),
      ]
    }
    const nextContent = contentEditedRef.current ? contentRef.current : recovery?.content ?? record?.content ?? ''
    contentRef.current = nextContent
    attachmentsRef.current = [...nextAttachments]
    setContent(nextContent)
    setAttachments(attachmentsRef.current)

    if (record !== undefined) {
      const base = new ConversationComposerDraftWriteGuard(record)
      durableBaseRef.current = base
      guardedBaseRef.current = recovery?.requireMatchingBase && recoveryBase !== undefined
        ? base : undefined
      lastPersistedContentRef.current = record?.content ?? ''
      lastPersistedDocumentsRef.current = storedDocuments
      dirtyRef.current = contentEditedRef.current || recovery?.content !== undefined || (localEdit && submissionId !== undefined)
      attachmentsEditedRef.current = pendingCompleteDraft || (localEdit && submissionId !== undefined)
      updateRestorePhase(key, 'ready')
    } else {
      updateRestorePhase(key, 'failed')
    }
  }, [setAttachments, setContent, updateRestorePhase])

  const retryRestore = useCallback(() => {
    const key = activeKeyRef.current
    if (key && key === persistenceKey && restorePhaseRef.current === 'failed') void restore(key)
    else requestDeferredRead(revision => revision + 1)
  }, [persistenceKey, restore])

  const clearEditorDraft = useCallback(() => {
    clearPersistTimer()
    setWebDraftIssue(undefined)
    changeRevisionRef.current += 1
    submittedRevisionRef.current = undefined
    restoredSubmissionRef.current = undefined
    dirtyRef.current = false
    contentEditedRef.current = false
    attachmentsEditedRef.current = false
    lastPersistedContentRef.current = ''
    lastPersistedDocumentsRef.current = '[]'
    durableBaseRef.current = undefined
    guardedBaseRef.current = undefined
    contentRef.current = ''
    attachmentsRef.current = []
    setContent('')
    setAttachments([])
  }, [clearPersistTimer, setAttachments, setContent])

  const resetProcessState = useCallback(() => {
    const lifecycle = androidResumeRef.current
    const remainsBackgrounded = lifecycle?.epoch === ownerEpochRef.current && !lifecycle.active
    invalidateOwner()
    promotionRef.current = undefined
    setPromotingKey(undefined)
    clearEditorDraft()
    setDeferredState(undefined)
    // Reset owns the empty editor. An in-flight read must never restore the old data.
    if (activeKeyRef.current && restorePhaseRef.current !== 'retired') {
      if (remainsBackgrounded) markBackgroundFlush()
      durableBaseRef.current = new ConversationComposerDraftWriteGuard(null)
      updateRestorePhase(activeKeyRef.current, 'ready')
    }
  }, [clearEditorDraft, invalidateOwner, markBackgroundFlush, updateRestorePhase])

  useEffect(() => subscribeConversationComposerDraftReset(resetProcessState), [resetProcessState])

  useEffect(() => subscribeConversationDraftAcceptance((key, submissionId) => {
    if (activeKeyRef.current !== key) return
    // Retire only this snapshot; a queued write can still advance the shared guard.
    durableBaseRef.current?.retireSubmission(submissionId)
    const displayed = restoredSubmissionRef.current
    if (displayed?.id === submissionId && displayed.revision === changeRevisionRef.current) {
      clearEditorDraft()
      // A different durable draft may exist if the submitted snapshot never saved.
      void restore(key)
    } else if (restorePhaseRef.current === 'loading') {
      // Invalidate a read that already resolved but has not hydrated the editor.
      void restore(key)
    }
  }), [clearEditorDraft, restore])

  useEffect(() => {
    const key = persistenceKey
    const previousKey = activeKeyRef.current
    invalidateOwner()
    promotionRef.current = undefined
    setPromotingKey(undefined)
    clearPersistTimer()

    activeKeyRef.current = key
    restorePhaseRef.current = 'loading'
    dirtyRef.current = false
    contentEditedRef.current = false
    attachmentsEditedRef.current = false
    lastPersistedContentRef.current = ''
    lastPersistedDocumentsRef.current = '[]'
    durableBaseRef.current = undefined
    guardedBaseRef.current = undefined
    changeRevisionRef.current = 0
    submittedRevisionRef.current = undefined
    restoredSubmissionRef.current = undefined

    if (previousKey && previousKey !== key) {
      contentRef.current = ''
      attachmentsRef.current = []
      setContent('')
      setAttachments([])
    }
    if (!key) return invalidateOwner

    // The editor may be mounted after React Native has already reported backgrounding.
    if (Platform.OS === 'android' && (AppState.currentState === 'background' || AppState.currentState === 'inactive')) {
      markBackgroundFlush()
    }
    // Ordinary process-only input is immediately editable; recovery from a retired editor must wait for its base.
    const recovery = readConversationDraftRecovery(key)
    if (recovery) {
      contentRef.current = recovery.requireMatchingBase ? '' : recovery.content ?? ''
      attachmentsRef.current = recovery.attachments.filter(isTemporaryDraftAttachment)
      dirtyRef.current = !recovery.requireMatchingBase && recovery.content !== undefined
      if (!recovery.requireMatchingBase && recovery.submissionId !== undefined) {
        submittedRevisionRef.current = changeRevisionRef.current
        restoredSubmissionRef.current = { id: recovery.submissionId, revision: changeRevisionRef.current }
      }
      setContent(contentRef.current)
      setAttachments(attachmentsRef.current)
    }
    const retire = () => {
      // This editor belongs to the removed record even if the same ID is restored before it unmounts.
      updateRestorePhase(key, 'retired')
      invalidateOwner()
      clearPersistTimer()
    }
    const id = composerDraftConversationId(key)
    const unsubscribeRemoval = subscribeConversationRecordRemoval(event => {
      if (id !== undefined && (event.kind === 'deleted' ? event.conversationId === id : !event.conversationIds.includes(id))) retire()
    })
    const unsubscribeInvalidation = subscribeConversationEditorInvalidation(ids => {
      if (id !== undefined && ids.has(id)) retire()
    })
    void restore(key)

    return () => {
      unsubscribeInvalidation()
      unsubscribeRemoval()
      const persistEditor = canPersistEditor() && !pendingDeferredRestore()
      retainPendingAttachmentEdits(key)
      const epoch = ownerEpochRef.current
      invalidateOwner()
      clearPersistTimer()
      if (activeKeyRef.current !== key || !persistEditor) return
      const warnOnWebUnload = Platform.OS === 'web'
      if (restorePhaseRef.current === 'ready') {
        if (dirtyRef.current) {
          const documentsSignature = JSON.stringify(draftDocumentSelections(attachmentsRef.current))
          const preserveStoredDocuments = shouldPreserveStoredDocuments(documentsSignature)
          if (warnOnWebUnload) {
            const write = pendingWriteRef.current
            const recovery = readConversationDraftRecovery(key)
            if (write?.epoch === epoch && write.revision === changeRevisionRef.current && recovery?.writeId === write.id
              && recovery.content === contentRef.current && recovery.submissionId === undefined
              && !!recovery.preserveStoredDocuments === preserveStoredDocuments
              && (preserveStoredDocuments || JSON.stringify(draftDocumentSelections(recovery.attachments)) === documentsSignature)) {
              // Requeue only a newer edit. Keep reload protection until this save or its guarded retry settles.
              write.detached = true
              retainConversationDraftRecovery(key, { ...recovery, attachments: [...attachmentsRef.current], warnOnWebUnload })
              return
            }
          }
          const base = guardedBaseRef.current ?? durableBaseRef.current
          if (Platform.OS === 'android' && base !== undefined) {
            void saveDetachedConversationDraft(key, { content: contentRef.current, attachments: [...attachmentsRef.current], preserveStoredDocuments, base })
          } else void persistSnapshot(key, contentRef.current, attachmentsRef.current, { preserveStoredDocuments, warnOnWebUnload })
        } else if (warnOnWebUnload && hasTemporaryDraftAttachments(attachmentsRef.current)) {
          retainConversationDraftRecovery(key, { attachments: [...attachmentsRef.current], warnOnWebUnload })
        }
      } else if (contentEditedRef.current || attachmentsEditedRef.current) {
        const recovery = readConversationDraftRecovery(key)
        const previousAttachments = recovery?.attachments ?? []
        const localAttachments = attachmentsEditedRef.current
          ? [...previousAttachments.filter(item => !isTemporaryDraftAttachment(item)), ...attachmentsRef.current.filter(isTemporaryDraftAttachment)]
          : previousAttachments
        if (contentEditedRef.current) {
          const preserveStoredDocuments = recovery?.content === undefined || recovery.preserveStoredDocuments === true
          // Queue the edit now; a new composer must read it after the write.
          void persistSnapshot(key, contentRef.current, localAttachments, { preserveStoredDocuments, warnOnWebUnload })
        } else if (localAttachments.length || recovery?.content !== undefined) {
          retainConversationDraftRecovery(key, { ...recovery, attachments: localAttachments, submissionId: undefined,
            ...(warnOnWebUnload ? { warnOnWebUnload: recovery?.content !== undefined || hasTemporaryDraftAttachments(localAttachments) } : {}) })
        } else {
          removeConversationDraftRecovery(key)
        }
      }
    }
  }, [canPersistEditor, clearPersistTimer, invalidateOwner, markBackgroundFlush, pendingDeferredRestore, persistenceKey, persistSnapshot, restore, retainPendingAttachmentEdits, setAttachments, setContent, shouldPreserveStoredDocuments, updateRestorePhase])

  const hydrated = restoreState?.key === persistenceKey && restoreState?.phase === 'ready'
  const restoringDeferredDraft = persistenceKey !== undefined && promotingKey === persistenceKey
  const ready = !resetStatus.pending && !restoringDeferredDraft && (!persistenceKey || hydrated)
  const restoreFailed = !!persistenceKey && restoreState?.key === persistenceKey && restoreState?.phase === 'failed'
  const deferredDraft = deferredState?.key === persistenceKey ? deferredState : undefined
  useEffect(() => {
    const key = persistenceKey
    if (!key || !hydrated || resetStatus.pending) return
    let current = true
    let revision = 0
    const read = async () => {
      const attempt = ++revision
      try {
        const draft = await loadDeferredConversationComposerDraft(key)
        if (current && revision === attempt) setDeferredState({ key, submissionId: draft?.submissionId })
      } catch {
        if (current && revision === attempt) setDeferredState({ key, failed: true })
      }
    }
    void read()
    const unsubscribe = subscribeDeferredConversationComposerDrafts(changedKey => { if (changedKey === key) void read() })
    return () => { current = false; unsubscribe() }
  }, [deferredReadRevision, hydrated, persistenceKey, resetStatus])

  useEffect(() => {
    const key = persistenceKey
    const id = deferredDraft?.submissionId
    if (!key || !id || !ready || sending || content.trim() || attachments.length
      || getConversationComposerDraftResetStatus().pending || pendingDeferredRestore()) return
    const epoch = ownerEpochRef.current
    const isCurrent = () => ownerEpochRef.current === epoch && activeKeyRef.current === key
    clearPersistTimer()
    const done = Promise.resolve().then(async () => {
      // A user's explicit clear is ordered before promotion. An accepted send
      // already disarmed its autosave and is checked by the storage owner.
      if (!isCurrent()) return
      if (dirtyRef.current) await flush(content, attachments)
      if (!isCurrent() || getConversationComposerDraftResetStatus().pending) return
      if (dirtyRef.current) throw new Error('draft_clear_not_saved')
      const next = await promoteDeferredConversationComposerDraft(key, id, createDraftSubmissionId())
      if (!isCurrent()) return
      if (!next) {
        // The store may now contain a draft written from another tab.
        setDeferredState(undefined)
        await restore(key)
        requestDeferredRead(revision => revision + 1)
        return
      }
      lastPersistedContentRef.current = next.record.content
      lastPersistedDocumentsRef.current = JSON.stringify(next.record.documents ?? [])
      durableBaseRef.current = new ConversationComposerDraftWriteGuard(next.record)
      submittedRevisionRef.current = undefined
      restoredSubmissionRef.current = undefined
      contentRef.current = next.record.content
      attachmentsRef.current = next.attachments
      setContent(next.record.content)
      setAttachments(next.attachments)
    }).catch(() => {
      if (isCurrent()) setDeferredState({ key, failed: true })
    }).finally(() => {
      if (promotionRef.current?.done !== done) return
      promotionRef.current = undefined
      setPromotingKey(undefined)
    })
    promotionRef.current = { key, epoch, done }
    setPromotingKey(key)
  }, [attachments, clearPersistTimer, content, deferredDraft?.submissionId, flush, pendingDeferredRestore,
    persistenceKey, ready, restore, sending, setAttachments, setContent])

  useEffect(() => {
    // Keep a background flush pending until clear settles. A successful clear
    // advances the owner epoch, invalidating the old request.
    if (resetStatus.pending || getConversationComposerDraftResetStatus().pending) return undefined
    const key = persistenceKey
    if (key && hydrated && recoveryConflictEpochRef.current === ownerEpochRef.current) {
      recoveryConflictEpochRef.current = undefined
      setDocumentSaveFailedEpoch(undefined)
      clearPersistTimer()
      dirtyRef.current = false
      contentEditedRef.current = false
      attachmentsEditedRef.current = false
      submittedRevisionRef.current = undefined
      restoredSubmissionRef.current = undefined
      void restore(key)
      return undefined
    }
    if (key && hydrated) retainPendingAttachmentEdits(key)
    const backgrounded = backgroundFlushEpochRef.current === ownerEpochRef.current
    // A rejected send can return an unsaved edit to the composer. Keep its background save pending until that send settles.
    if (backgrounded && hydrated && sending && !canPersistEditor()) return undefined
    const resume = androidResumeRef.current
    const resumed = resume?.epoch === ownerEpochRef.current && resume.active ? resume : undefined
    const retryDocumentsOnResume = resumed?.failed === 'documents'
    if (resumed) resumed.failed = undefined
    if (key && backgrounded && restoreFailed && contentEditedRef.current && resume?.epoch === ownerEpochRef.current) {
      const attempt = resume.active ? 'restoreRetriedOnResume' : 'restoreRetriedInBackground'
      if (!resume[attempt]) {
        // The original selections must be read before saving edits. Storage may only recover on resume.
        resume[attempt] = true
        retryRestore()
        return undefined
      }
    }
    // Android input can arrive after the first background pass. The timer may not run until the app resumes.
    const flushOnBackground = hydrated && (backgrounded || (resume?.epoch === ownerEpochRef.current && !resume.active))
    if (flushOnBackground) backgroundFlushEpochRef.current = undefined
    // Only a new edit may replace the submitted snapshot, even while sending.
    if (!key || !hydrated || !canPersistEditor() || pendingDeferredRestore()) return undefined

    const documentsSignature = JSON.stringify(draftDocumentSelections(attachments))
    const preserveStoredDocuments = shouldPreserveStoredDocuments(documentsSignature)
    const volatile = readConversationDraftRecovery(key)
    const samePendingWrite = volatile?.content === content && volatile.submissionId === undefined
      && !!volatile.preserveStoredDocuments === preserveStoredDocuments
      && (preserveStoredDocuments || JSON.stringify(draftDocumentSelections(volatile.attachments)) === documentsSignature)
    if (attachments.length > 0 || volatile?.content !== undefined) {
      retainConversationDraftRecovery(key, {
        attachments: [...attachments],
        ...(volatile?.content !== undefined ? { content, preserveStoredDocuments, writeId: samePendingWrite ? volatile.writeId : undefined,
          base: volatile.requireMatchingBase ? volatile.base : durableBaseRef.current?.base,
          requireMatchingBase: volatile.requireMatchingBase, warnOnWebUnload: samePendingWrite && volatile.warnOnWebUnload } : {}),
      })
    } else {
      removeConversationDraftRecovery(key)
    }
    if (getConversationComposerDraftResetStatus().pending
      || (!dirtyRef.current && content === lastPersistedContentRef.current && documentsSignature === lastPersistedDocumentsRef.current)) return undefined
    dirtyRef.current = true

    const pending = pendingWriteRef.current
    if (samePendingWrite && pending?.id === volatile?.writeId
      && pending?.epoch === ownerEpochRef.current && pending.revision === changeRevisionRef.current) {
      if (flushOnBackground) pending.retry = 'background'
      if (pending.retry) return undefined
    }
    if (flushOnBackground) {
      void flush(content, attachments, Platform.OS === 'android' || Platform.OS === 'web' ? 'background' : undefined)
      return undefined
    }
    if (retryDocumentsOnResume) {
      // Explicit document changes should not wait for a typing timer after storage recovers.
      void flush(content, attachments)
      return undefined
    }

    clearPersistTimer()
    const contentAtSchedule = content
    const attachmentsAtSchedule = [...attachments]
    const epoch = ownerEpochRef.current
    const revision = changeRevisionRef.current
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null
      if (getConversationComposerDraftResetStatus().pending || ownerEpochRef.current !== epoch
        || (!dirtyRef.current && contentAtSchedule === lastPersistedContentRef.current && documentsSignature === lastPersistedDocumentsRef.current)) return
      const retry = Platform.OS === 'web' ? 'autosave' : undefined
      void persistSnapshot(key, contentAtSchedule, attachmentsAtSchedule, { preserveStoredDocuments, retry }).then((saved) => {
        if (!saved || activeKeyRef.current !== key || ownerEpochRef.current !== epoch || changeRevisionRef.current !== revision) return
        if (contentRef.current === contentAtSchedule && JSON.stringify(draftDocumentSelections(attachmentsRef.current)) === documentsSignature) {
          dirtyRef.current = false
          contentEditedRef.current = false
          attachmentsEditedRef.current = false
          lastPersistedContentRef.current = contentAtSchedule
          lastPersistedDocumentsRef.current = documentsSignature
        }
      })
    }, COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS)

    return clearPersistTimer
  }, [appStateRevision, attachments, canPersistEditor, clearPersistTimer, content, flush, pendingDeferredRestore, persistenceKey, persistSnapshot, hydrated, resetStatus, restore, restoreFailed, restoreState, retainPendingAttachmentEdits, retryRestore, sending, shouldPreserveStoredDocuments])

  return { ready, documentSendPending, claimDocumentSend, resetPending: resetStatus.pending, restoreFailed: restoreFailed || !!deferredDraft?.failed,
    documentSaveFailed: ready && documentSaveFailedEpoch === ownerEpochRef.current, retryDraftSave,
    webDraftSaveFailed: ready && webDraftIssue?.epoch === ownerEpochRef.current && webDraftIssue.kind === 'failed',
    webDraftConflict: ready && webDraftIssue?.epoch === ownerEpochRef.current && webDraftIssue.kind === 'conflict',
    deferredDraftWaiting: !!deferredDraft?.submissionId, restoringDeferredDraft, pendingDeferredRestore,
    appendTranscript, hasPendingAppend, rebasePendingAppend,
    retryRestore, captureOwner, captureUnchangedDraft, captureOwnerSignal, readCurrentContent, setCurrentContent, readCurrentAttachments, setCurrentAttachments, markChanged, markAttachmentsChanged, flush, flushDocumentEdit, beginSubmission }
}

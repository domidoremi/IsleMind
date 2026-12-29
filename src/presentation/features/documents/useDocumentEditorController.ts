import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { usePreventRemove, type NavigationAction, type NavigationProp, type ParamListBase } from 'expo-router/react-navigation'
import { AccessibilityInfo, AppState, BackHandler, Platform } from 'react-native'
import type { TextInput } from '@/components/ui/AppText'
import { isWebClipboardWritePending, subscribeWebClipboardWrites, writeClipboardText } from '@/presentation/app-shell/clipboardRuntime'
import { useTranslation } from 'react-i18next'
import { useActionFeedback } from '@/hooks/useActionFeedback'
import { useIsleDialog } from '@/components/ui/isle'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { useBrowserLeaveGuard, type StageBrowserApproval } from '@/presentation/app-shell/useBrowserLeaveGuard'
import { DocumentConflictError, DocumentRecoveryConflictError, DocumentRecoveryCursor, documentRecoveryKey, documentDraftFromMessage, parseDocumentReviewContext, type DocumentDraft, type DocumentRecoveryContent, type DocumentRepository, type DocumentRevisionSource, type SavedDocument } from '@/modules/documents'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'
import { useChatStore } from '@/store/chatStore'
import type { DocumentRevisionBase } from './DocumentRevisionPanel'
import { documentEditorViewReducer, INITIAL_DOCUMENT_EDITOR_VIEW } from './documentEditorViewState'
import type { DocumentTextMatch } from './documentTextSearch'
import { revealDocumentTextMatch } from './revealDocumentTextMatch'
import { resolveDocumentDraftState } from './documentDraftState'
import { documentDateLabel } from './documentDatePresentation'
import { documentMarkdownFilename } from './documentLibraryPresentation'
import { captureDocumentCatalogSave, removeDeletedDocumentFromCatalog } from './useDocumentLibraryViewState'

type WebEditorInput = TextInput & Pick<HTMLTextAreaElement, 'selectionStart' | 'selectionEnd' | 'selectionDirection' | 'setSelectionRange' | 'scrollTop'>
type BodySelection = { start: number; end: number; direction?: WebEditorInput['selectionDirection'] }
type EditorRouteParams = { id?: string; conversationId?: string; messageId?: string }
type EditorSearchParams = { [K in keyof EditorRouteParams]: string | string[] }
type EditorScope = EditorRouteParams & { repository: DocumentRepository; invalidLink: boolean }
type EditorOperation = 'save' | 'saveCopy' | 'reload' | 'delete' | 'accept' | 'discard'
type RecoveryError = 'recoveryLoadFailed' | 'recoverySaveFailed' | 'recoveryConflict'
class RecoveryWriteError extends Error {}
type EditorContent = {
  draft: DocumentDraft | null
  /** Validated recovery text whose saved baseline could not be read. Never an editable draft. */
  recoveryPreview?: DocumentDraft
  /** The original is readable, but the recovery cursor is unknown. Never eligible for save or copy-as-new. */
  savedPreview?: Pick<SavedDocument, 'title' | 'body'>
  /** One in-memory undo point; recovery stores only the current draft. */
  beforeRevision?: DocumentDraft
  saved: SavedDocument | null
  initialDraft: DocumentDraft | null
  loading: boolean
  error: 'invalidLink' | 'loadFailed' | 'notFound' | 'sourceUnavailable' | 'saveFailed' | 'createBlankFailed' | 'reloadFailed' | 'conflict' | null
  recoveryError: RecoveryError | null
  recoveryRetrying?: boolean
  clearingRecovery?: boolean
  operation: EditorOperation | null
  promotedId?: string
  createdBlankId?: string
}
type EditorState = EditorContent & { scope: EditorScope }
type RecoverySession = {
  cursor: DocumentRecoveryCursor
  content: DocumentRecoveryContent | null
  pending?: DocumentRecoveryContent | null
  tail: Promise<boolean>
  writing: boolean
  paused: boolean
  retired: boolean
  conflicted: boolean
}
type EditorConfirmation = { kind: 'editor' | 'leave'; controller: AbortController }
export type DocumentMarkdownShare = (body: string, filename: string, options: { signal: AbortSignal }) => Promise<void>
type EditorSession = {
  scope: EditorScope
  lifetime: AbortController
  confirmation?: EditorConfirmation
  allowLeave: boolean
  recovery?: RecoverySession
}
const emptyContent: EditorContent = { draft: null, saved: null, initialDraft: null, loading: true, error: null, recoveryError: null, operation: null }

function cancelConfirmation(session: EditorSession | null, kind?: EditorConfirmation['kind']) {
  const confirmation = session?.confirmation
  if (!session || !confirmation || (kind && confirmation.kind !== kind)) return
  session.confirmation = undefined
  confirmation.controller.abort()
}

function recoverySession(cursor: DocumentRecoveryCursor, content: DocumentRecoveryContent | null): RecoverySession {
  return { cursor, content, tail: Promise.resolve(true), writing: false, paused: false, retired: false, conflicted: false }
}
function sameRecoveryContent(left: DocumentRecoveryContent | null | undefined, right: DocumentRecoveryContent | null) {
  return left === right || (!!left && !!right && left.draft === right.draft && left.saved === right.saved && left.initialDraft === right.initialDraft)
}

function recoveryContent(snapshot: EditorContent): DocumentRecoveryContent | null | undefined {
  const { loading, draft, saved, initialDraft } = snapshot
  if (loading || !draft || !initialDraft) return undefined
  return resolveDocumentDraftState(snapshot).dirty ? { draft, saved, initialDraft } : null
}

function isPromotion(state: EditorState, next: EditorScope) {
  return !next.invalidLink && !!state.promotedId && state.promotedId === next.id && state.scope.repository === next.repository
    && state.scope.conversationId === next.conversationId && state.scope.messageId === next.messageId
}

function parseEditorRouteParams({ id, conversationId, messageId }: EditorSearchParams): EditorRouteParams | null {
  if ((id !== undefined && (typeof id !== 'string' || !id))
    || (conversationId !== undefined && (typeof conversationId !== 'string' || !conversationId))
    || (messageId !== undefined && (typeof messageId !== 'string' || !messageId))) return null
  return { id, conversationId, messageId }
}

export function useDocumentEditorController(repository: DocumentRepository) {
  const { t, i18n } = useTranslation()
  const dialog = useIsleDialog()
  const navigation = useNavigation<NavigationProp<ParamListBase & { 'documents/edit': EditorRouteParams }, 'documents/edit'>>()
  const params = parseEditorRouteParams(useLocalSearchParams<EditorSearchParams>())
  const { id, conversationId, messageId } = params ?? {}
  const invalidLink = params === null
  const scope = useMemo(() => ({ repository, id, conversationId, messageId, invalidLink }), [repository, id, conversationId, messageId, invalidLink])
  const copyFeedback = useActionFeedback()
  const resetCopyFeedback = copyFeedback.reset
  const [state, setState] = useState<EditorState>(() => ({ scope, ...emptyContent }))
  const [sharing, setSharing] = useState(false)
  const shareOperation = useRef<AbortController | null>(null)
  const latestState = useRef(state)
  // Native events can queue edits and a command before React renders either one.
  const publishState = useCallback((next: EditorState) => {
    const previous = latestState.current
    if (previous.scope !== next.scope || previous.draft?.body !== next.draft?.body
      || previous.recoveryPreview?.body !== next.recoveryPreview?.body || previous.savedPreview !== next.savedPreview) resetCopyFeedback()
    latestState.current = next
    setState(next)
  }, [resetCopyFeedback])
  // Hide the former document immediately, except when adopting our own create/copy result.
  const { draft, saved, initialDraft, loading, error, recoveryError, recoveryRetrying, clearingRecovery, operation, beforeRevision } = state.scope === scope || isPromotion(state, scope) ? state : emptyContent
  const busy = operation !== null
  const copyPending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const sessionRef = useRef<EditorSession | null>(null)
  useFocusEffect(useCallback(() => () => {
    cancelConfirmation(sessionRef.current, 'editor')
    shareOperation.current?.abort()
    resetCopyFeedback({ preservePendingOperation: true })
  }, [resetCopyFeedback]))
  const [readAttempt, setReadAttempt] = useState(0)
  const [view, dispatchView] = useReducer(documentEditorViewReducer, INITIAL_DOCUMENT_EDITOR_VIEW)
  const activeView = useRef(view)
  useLayoutEffect(() => { activeView.current = view }, [view])
  const preview = view.mode === 'preview'
  const [writingFocused, setWritingFocused] = useState(false)
  const bodyInput = useRef<TextInput>(null)
  const bodySelection = useRef<BodySelection>({ start: 0, end: 0 })
  const bodyScroll = useRef(0)
  const resumeWriting = useRef<{ focus: boolean; reveal?: boolean } | null>(null)
  const { dirty, canSave, status: saveStatus } = resolveDocumentDraftState({ draft, saved, initialDraft })
  const guardLeave = dirty || busy || !!clearingRecovery
  useAppUpdateBlocker(loading || guardLeave || sharing || view.panel !== null, 'document-edit')

  useEffect(() => {
    if (view.panel === 'sources' && view.sourceTab === 'review' && !draft?.reviewContext) dispatchView({ type: 'close-panel' })
  }, [draft?.reviewContext, view.panel, view.sourceTab])

  useLayoutEffect(() => {
    const previous = latestState.current
    const promoted = isPromotion(previous, scope)
    let session = sessionRef.current
    if (promoted && session) {
      // Adopting our saved ID keeps any command already started on this document.
      session.scope = scope
    } else {
      sessionRef.current = null
      cancelConfirmation(session)
      shareOperation.current?.abort()
      session?.lifetime.abort()
      session = { scope, lifetime: new AbortController(), allowLeave: false }
    }
    sessionRef.current = session
    if (previous.scope !== scope) publishState(promoted ? { ...previous, scope, promotedId: undefined } : { scope, ...emptyContent })
    if (!promoted) {
      dispatchView({ type: 'reset' })
      setWritingFocused(false)
      resumeWriting.current = null
      bodySelection.current = { start: 0, end: 0 }
      bodyScroll.current = 0
    }
  }, [scope, publishState])

  useLayoutEffect(() => () => {
    const session = sessionRef.current
    sessionRef.current = null
    cancelConfirmation(session)
    shareOperation.current?.abort()
    session?.lifetime.abort()
  }, [])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', status => {
      if (status !== 'active') shareOperation.current?.abort()
    })
    return () => subscription.remove()
  }, [])

  function isCurrent(session: EditorSession) { return sessionRef.current === session }
  function currentSession() { return sessionRef.current?.scope === scope ? sessionRef.current : null }
  function update(session: EditorSession, patch: Partial<EditorContent>) {
    const previous = latestState.current
    if (isCurrent(session) && previous.scope === session.scope) {
      const next = { ...previous, ...patch }
      const changed = next.draft !== previous.draft || next.saved !== previous.saved
      if (changed) {
        next.beforeRevision = patch.beforeRevision
        // A lower editor can still veto a multi-screen dismissal after we clear
        // this draft. Resume on a new foreground edit, never on focus alone.
        if (session.recovery?.retired && next.draft && next.saved === previous.saved && navigation.isFocused()) {
          session.recovery.retired = false
        }
      }
      publishState(next)
      if (!next.loading && (previous.loading || changed)) requestRecovery(session, next)
    }
  }

  function updateRecoveryError(recovery: RecoverySession, recoveryError: RecoveryError | null) {
    const session = sessionRef.current
    if (session?.recovery === recovery) update(session, {
      recoveryError, recoveryRetrying: false, clearingRecovery: !recovery.conflicted && recovery.pending === null,
    })
  }

  function requestRecovery(session: EditorSession, snapshot: EditorContent = latestState.current, forceWrite = false): Promise<boolean> {
    const recovery = session.recovery
    const store = session.scope.repository.draftRecovery
    if (!recovery || !store || recovery.retired || recovery.paused || recovery.conflicted) return recovery?.tail ?? Promise.resolve(true)
    const content = recoveryContent(snapshot)
    if (content === undefined) return recovery.tail
    if (recovery.writing && content === null && snapshot.clearingRecovery) return recovery.tail
    if (!forceWrite && !recovery.writing && recovery.pending === undefined && sameRecoveryContent(recovery.content, content)) return recovery.tail
    recovery.pending = content
    // Reverting the text is synchronous, but reopening must not recover the old edit.
    if ((content === null) !== !!snapshot.clearingRecovery) update(session, { clearingRecovery: content === null })
    if (recovery.writing) return recovery.tail
    recovery.writing = true
    recovery.tail = Promise.resolve().then(async () => {
      try {
        while (recovery.pending !== undefined && !recovery.retired) {
          const next = recovery.pending
          recovery.pending = undefined
          try {
            await store.write(recovery.cursor, next)
          } catch (reason) {
            if (recovery.pending === undefined) recovery.pending = next
            recovery.conflicted = reason instanceof DocumentRecoveryConflictError
            updateRecoveryError(recovery, recovery.conflicted ? 'recoveryConflict' : 'recoverySaveFailed')
            return false
          }
          recovery.content = next
          // Save and background flushes may have requested this same draft while the write was pending.
          if (sameRecoveryContent(recovery.pending, next)) recovery.pending = undefined
        }
        updateRecoveryError(recovery, null)
        return true
      } finally {
        // Release before another microtask can queue an edit on an already drained writer.
        recovery.writing = false
      }
    })
    if (snapshot.recoveryError === 'recoverySaveFailed') update(session, { recoveryRetrying: true })
    return recovery.tail
  }

  async function prepareRecovery(session: EditorSession): Promise<DocumentRecoveryCursor | undefined> {
    const recovery = session.recovery
    if (!recovery) return undefined
    const retained = await requestRecovery(session)
    if (recovery.conflicted) throw new DocumentRecoveryConflictError()
    if (!retained) throw new RecoveryWriteError()
    recovery.paused = true
    return recovery.cursor
  }

  function recoveryCommitted(session: EditorSession, retired = false) {
    if (!session.recovery) return
    session.recovery.content = null
    session.recovery.pending = undefined
    session.recovery.retired = retired
    if (latestState.current.clearingRecovery) update(session, { clearingRecovery: false })
  }

  async function discardRecovery(session: EditorSession) {
    const recovery = session.recovery
    if (!recovery || !repository.draftRecovery) return
    recovery.paused = true
    await recovery.tail
    try { await repository.draftRecovery.write(recovery.cursor, null) }
    catch (reason) {
      if (reason instanceof DocumentRecoveryConflictError) recovery.conflicted = true
      throw reason
    }
    recoveryCommitted(session)
  }

  useEffect(() => {
    const session = currentSession()
    const previous = latestState.current
    if (!session || isPromotion(previous, scope) || (previous.scope === scope && !previous.loading)) return
    if (scope.invalidLink) { update(session, { error: 'invalidLink', loading: false }); return }
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && isCurrent(session)
    const recoveryPreview = () => {
      const draft = session.recovery?.content?.draft
      // An empty title is a valid intermediate edit, but cannot be saved to the library.
      return draft && !draft.title.trim() ? { ...draft, title: t('documents.untitled') } : draft
    }
    void (async () => {
      if (repository.draftRecovery) {
        let restored
        try { restored = await repository.draftRecovery.load(documentRecoveryKey(scope)) }
        catch {
          if (current()) update(session, { recoveryError: 'recoveryLoadFailed', recoveryPreview: recoveryPreview() })
          return
        }
        if (!current()) return
        session.recovery = recoverySession(restored.cursor, restored.content)
        if (restored.content) {
          const content = restored.content
          const latest = id ? await repository.get(id, { signal: controller.signal }) : undefined
          if (!current()) return
          update(session, { ...content, error: content.saved && latest?.revision !== content.saved.revision ? 'conflict' : null })
          return
        }
      }
      if (id) {
        const document = await repository.get(id, { signal: controller.signal })
        if (!current()) return
        if (!document) { update(session, { error: 'notFound' }); return }
        update(session, { saved: document, initialDraft: document, draft: document })
      } else if (conversationId || messageId) {
        const findSource = () => useChatStore.getState().conversations.find((item) => item.id === conversationId)
        if (conversationId && !findSource()) await useChatStore.getState().ensureLoaded(conversationId, controller.signal)
        if (!current()) return
        const conversation = findSource()
        const message = conversation?.messages.find((item) => item.id === messageId)
        if (!conversation || !message) { update(session, { error: 'sourceUnavailable' }); return }
        let imported: DocumentDraft
        try {
          const visibleText = readVisibleChatMessageText(message, t)
          imported = documentDraftFromMessage(conversation, { ...message, content: visibleText, responseText: visibleText })
        } catch {
          update(session, { error: 'sourceUnavailable' })
          return
        }
        update(session, { initialDraft: imported, draft: imported })
      } else {
        const blank = { title: t('documents.untitled'), body: '' }
        update(session, { initialDraft: blank, draft: blank })
      }
    })().catch(() => {
      if (current()) update(session, { error: 'loadFailed', recoveryPreview: recoveryPreview() })
    }).finally(() => { if (current()) update(session, { loading: false }) })
    return () => controller.abort()
    // Read only on entry or explicit retry; changing language must not discard an edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, readAttempt])

  useEffect(() => {
    const session = currentSession()
    const store = repository.draftRecovery
    if (!session || !store) return
    const flush = () => { if (isCurrent(session)) void requestRecovery(session) }
    const subscription = AppState.addEventListener('change', status => { if (status !== 'active') flush() })
    const visibility = () => { if (document.visibilityState !== 'visible') flush() }
    const pageExit = () => {
      const recovery = session.recovery
      if (!isCurrent(session) || !store.stagePageExit || !recovery || recovery.retired || recovery.paused || recovery.conflicted) return
      const content = recoveryContent(latestState.current)
      if (content === undefined || (!recovery.writing && sameRecoveryContent(recovery.content, content))) return
      // Unlike beforeunload, this only runs after the user lets the page leave.
      try { store.stagePageExit(recovery.cursor, content) }
      catch { update(session, { recoveryError: 'recoverySaveFailed' }) }
      flush()
    }
    if (Platform.OS === 'web') {
      document.addEventListener('visibilitychange', visibility)
      window.addEventListener('pagehide', pageExit)
    }
    return () => {
      subscription.remove()
      if (Platform.OS === 'web') {
        document.removeEventListener('visibilitychange', visibility)
        window.removeEventListener('pagehide', pageExit)
      }
    }
    // The session owns its write queue independently of React's effect lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope])

  // Publish a new ID only after the matching saved state has committed. The
  // screen-scoped action cannot replace the ID of a chat covering this editor.
  const promotedId = state.scope === scope ? state.promotedId : undefined
  useEffect(() => {
    if (promotedId && sessionRef.current?.scope === scope) navigation.setParams({ id: promotedId })
  }, [navigation, promotedId, scope])

  // A separate document needs its own recovery read, not promotion of the unreadable cursor.
  const createdBlankId = state.scope === scope ? state.createdBlankId : undefined
  useFocusEffect(useCallback(() => {
    if (createdBlankId && sessionRef.current?.scope === scope) navigation.setParams({ id: createdBlankId })
  }, [createdBlankId, navigation, scope]))

  function matchesSnapshot(session: EditorSession, reviewedDraft: DocumentDraft | null, reviewedSaved: SavedDocument | null) {
    const current = latestState.current
    return isCurrent(session) && current.scope === session.scope && current.draft === reviewedDraft && current.saved === reviewedSaved
  }
  async function confirmCurrent(session: EditorSession, options: Parameters<typeof dialog.confirm>[0],
    { draft: reviewedDraft, saved: reviewedSaved }: Pick<EditorContent, 'draft' | 'saved'> = { draft, saved },
    kind: EditorConfirmation['kind'] = 'editor') {
    const canConfirm = () => (kind === 'leave' || navigation.isFocused()) && !latestState.current.operation
      && matchesSnapshot(session, reviewedDraft, reviewedSaved)
    if (session.confirmation || !canConfirm()) return false
    const confirmation = { kind, controller: new AbortController() }
    session.confirmation = confirmation
    const { signal } = confirmation.controller
    try {
      const confirmed = await dialog.confirm({ ...options, signal })
      return confirmed && !signal.aborted && canConfirm()
    } catch { return false }
    finally {
      if (session.confirmation === confirmation) session.confirmation = undefined
    }
  }

  async function confirmLeave(action: () => void, stageApproval?: StageBrowserApproval) {
    const session = currentSession()
    if (!session) return
    if (session.allowLeave) { stageApproval?.(() => isCurrent(session) && session.allowLeave); action(); return }
    const snapshot = latestState.current
    // A multi-screen dismiss can legitimately remove an editor under a chat.
    // Replay only against the stack that requested the discard.
    const stack = navigation.getState()
    const isApproved = () => navigation.getState() === stack && !latestState.current.operation && matchesSnapshot(session, snapshot.draft, snapshot.saved)
    if (!resolveDocumentDraftState(snapshot).dirty) {
      if (snapshot.operation || session.confirmation) return
      const recovery = session.recovery
      if (snapshot.clearingRecovery && recovery?.writing) {
        if (!begin(session, 'discard')) return
        try {
          // Join this write rather than queueing a second clear or clearing a new owner's draft.
          if (!await recovery.tail && !recovery.conflicted) return
        } finally { finish(session) }
      } else if (snapshot.clearingRecovery && snapshot.recoveryError === 'recoverySaveFailed') {
        if (!await confirmCurrent(session, { title: t('documents.leaveAnyway'), message: t('documents.recoveryClearFailed'),
          confirmLabel: t('documents.leaveAnyway'), cancelLabel: t('common.cancel'), tone: 'danger' }, snapshot, 'leave')) return
      }
      if (!isApproved()) return
      stageApproval?.(isApproved)
      action()
      return
    }
    const confirmed = await confirmCurrent(session, { title: t('documents.discardTitle'),
      message: t(snapshot.saved ? 'documents.discardMessage' : 'documents.discardNewMessage'),
      confirmLabel: t('documents.discard'), cancelLabel: t('common.cancel'), tone: 'danger' }, snapshot, 'leave')
    if (!confirmed || !isApproved()) return
    const reportDiscardError = (reason: unknown) => {
      update(session, { recoveryError: reason instanceof DocumentRecoveryConflictError ? 'recoveryConflict' : 'recoverySaveFailed' })
    }
    if (stageApproval) {
      stageApproval(isApproved, () => {
        if (session.recovery) session.recovery.retired = true
        // The browser is already leaving this route. A failed clear retains the draft.
        void discardRecovery(session).catch(reportDiscardError)
      })
      action()
      return
    }
    if (!begin(session, 'discard')) return
    try {
      // An approved exit can discard this editor's draft without clearing another writer's record.
      if (!session.recovery?.conflicted) await discardRecovery(session)
    }
    catch (reason) {
      reportDiscardError(reason)
      if (!(reason instanceof DocumentRecoveryConflictError)) return
    }
    finally { finish(session) }
    if (!isApproved()) { if (isCurrent(session)) void requestRecovery(session); return }
    if (session.recovery) session.recovery.retired = true
    action()
  }

  usePreventRemove(guardLeave, ({ data }) => {
    void confirmLeave(() => navigation.dispatch(data.action))
  })
  const guardPendingAndroidEdit = useEffectEvent((action: NavigationAction, preventDefault: () => void) => {
    if (guardLeave || !currentSession()) return
    const current = latestState.current
    if (!current.operation && !current.clearingRecovery && !resolveDocumentDraftState(current).dirty) return
    preventDefault()
    void confirmLeave(() => navigation.dispatch(action))
  })
  useEffect(() => {
    if (Platform.OS !== 'android') return
    // Hardware Back can dispatch before React commits the text input's update.
    return navigation.addListener('beforeRemove', event => {
      if (!event.defaultPrevented) guardPendingAndroidEdit(event.data.action, event.preventDefault)
    })
  }, [navigation])
  const handleAndroidLeafBack = useEffectEvent(() => {
    if (!currentSession() || !navigation.isFocused() || navigation.canGoBack()) return false
    const current = latestState.current
    if (current.operation) return true
    if (!current.clearingRecovery && !resolveDocumentDraftState(current).dirty) return false
    // Without a back stack Android exits without emitting beforeRemove. Use
    // the editor's fallback destination so the ordinary discard guard runs.
    const source = sourceChatParams()
    navigation.dispatch({ type: 'REPLACE', target: navigation.getState().key, payload: source
      ? { name: 'chat/[id]', params: source }
      : { name: 'documents/index' } })
    return true
  })
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => handleAndroidLeafBack())
    return () => subscription.remove()
  }, [navigation])
  useBrowserLeaveGuard(guardLeave, confirmLeave, () => {
    const session = currentSession()
    const current = latestState.current
    return !!session && current.scope === session.scope
      && (current.operation !== null || !!current.clearingRecovery || resolveDocumentDraftState(current).dirty)
  })

  function changePreview(next: boolean, focusBody = true) {
    if (next === preview) return
    if (next) {
      resumeWriting.current = null
      if (Platform.OS === 'web' && bodyInput.current) {
        const element = bodyInput.current as WebEditorInput
        bodySelection.current = { start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection }
        bodyScroll.current = element.scrollTop
      }
      bodyInput.current?.blur()
      setWritingFocused(false)
    } else resumeWriting.current = { focus: focusBody }
    dispatchView({ type: 'mode', mode: next ? 'preview' : 'write' })
  }

  const restoreBlocked = Platform.OS === 'android' && busy
  function applyBodySelection(input: TextInput, focus: boolean, reveal = false) {
    const length = latestState.current.draft?.body.length ?? 0
    const start = Math.min(bodySelection.current.start, length)
    const end = Math.min(bodySelection.current.end, length)
    if (Platform.OS === 'web') {
      const element = input as WebEditorInput
      if (reveal) {
        if (focus) input.focus()
        element.setSelectionRange?.(start, end, bodySelection.current.direction)
        revealDocumentTextMatch(input as unknown as HTMLTextAreaElement, { start, end })
      } else {
        if (focus) input.focus()
        element.setSelectionRange?.(start, end, bodySelection.current.direction)
        element.scrollTop = bodyScroll.current
      }
    } else {
      if (focus) input.focus()
      input.setSelection?.(start, end)
    }
  }

  function selectBodyText(match: DocumentTextMatch) {
    const session = currentSession()
    if (!session || !draft || !navigation.isFocused() || session.confirmation || latestState.current.operation
      || !matchesSnapshot(session, draft, saved)) return false
    bodySelection.current = { ...match, direction: 'forward' }
    if (activeView.current.mode === 'preview') {
      resumeWriting.current = { focus: true, reveal: true }
      dispatchView({ type: 'mode', mode: 'write' })
    } else {
      resumeWriting.current = null
      if (!bodyInput.current) return false
      applyBodySelection(bodyInput.current, true, true)
    }
    return true
  }

  useEffect(() => {
    const resume = resumeWriting.current
    // Android ignores focus requests while the input is disabled by a write.
    if (preview || restoreBlocked || !resume) return
    const session = sessionRef.current
    const frame = requestAnimationFrame(() => {
      if (resumeWriting.current !== resume || (Platform.OS === 'android' && latestState.current.operation)) return
      resumeWriting.current = null
      const input = bodyInput.current
      if (!input || !session || !isCurrent(session) || !navigation.isFocused()) return
      applyBodySelection(input, resume.focus, resume.reveal)
    })
    return () => cancelAnimationFrame(frame)
  }, [preview, restoreBlocked, scope, navigation])

  function sourceChatParams() {
    return conversationId && messageId
      ? { id: encodeConversationRouteParam(conversationId), messageId: encodeURIComponent(messageId) }
      : undefined
  }
  function returnToLibrary() { router.replace('/documents') }
  function returnFromEditor() {
    if (router.canGoBack()) { router.back(); return }
    const source = sourceChatParams()
    if (source) { router.replace({ pathname: '/chat/[id]', params: source }); return }
    returnToLibrary()
  }
  function failure(session: EditorSession, reason: unknown) {
    if (reason instanceof DocumentRecoveryConflictError) {
      if (session.recovery) session.recovery.conflicted = true
      update(session, { recoveryError: 'recoveryConflict' })
    } else if (reason instanceof RecoveryWriteError) update(session, { recoveryError: 'recoverySaveFailed' })
    else if (latestState.current.recoveryPreview) update(session, { error: 'saveFailed', recoveryError: null })
    else update(session, { error: reason instanceof DocumentConflictError ? 'conflict' : 'saveFailed' })
  }
  function begin(session: EditorSession, operation: EditorOperation) {
    if (!isCurrent(session) || latestState.current.operation || session.confirmation) return false
    update(session, { operation })
    return true
  }
  function finish(session: EditorSession) {
    if (session.recovery) session.recovery.paused = false
    update(session, { operation: null })
  }
  function editDraft(patch: Partial<Pick<DocumentDraft, 'title' | 'body'>>) {
    const session = currentSession()
    const { draft, operation } = latestState.current
    if (!session || operation || !draft) return
    const next = { ...draft, ...patch }
    if (next.title !== draft.title || next.body !== draft.body) update(session, { draft: next })
  }
  function retryRead() {
    const session = currentSession()
    const { operation, loading, draft } = latestState.current
    if (!session || operation || loading || draft) return
    update(session, { loading: true, error: null, recoveryError: null, recoveryPreview: undefined, savedPreview: undefined })
    setReadAttempt(value => value + 1)
  }

  function retryRecovery() {
    const session = currentSession()
    const snapshot = latestState.current
    if (!session || !navigation.isFocused() || session.confirmation || snapshot.operation || session.recovery?.writing
      || snapshot.recoveryError !== 'recoverySaveFailed') return
    void requestRecovery(session, snapshot, true)
  }

  const unreadableDraft = !loading && !draft && recoveryError === 'recoveryLoadFailed'
    && !state.recoveryPreview && !state.savedPreview
  const canCreateBlank = unreadableDraft && !invalidLink && !id && !conversationId && !messageId
  async function createBlank() {
    const session = currentSession()
    if (!session || !canCreateBlank || latestState.current !== state || !navigation.isFocused() || !begin(session, 'save')) return
    update(session, { error: null })
    const commitCatalog = captureDocumentCatalogSave(repository)
    let created: SavedDocument
    try {
      created = await repository.create({ title: t('documents.untitled'), body: '' })
    } catch {
      update(session, { error: 'createBlankFailed', operation: null })
      return
    }
    update(session, { loading: true, createdBlankId: created.id, recoveryError: null, operation: null })
    commitCatalog(created)
  }

  const canViewSaved = unreadableDraft && !!id && !busy
  async function viewSaved() {
    const session = currentSession()
    if (!session || !id || !canViewSaved || latestState.current !== state || !navigation.isFocused()) return
    update(session, { loading: true, error: null, recoveryError: null })
    try {
      const original = await repository.get(id, { signal: session.lifetime.signal })
      update(session, { loading: false, recoveryError: 'recoveryLoadFailed', error: original ? null : 'notFound',
        savedPreview: original ? { title: original.title, body: original.body } : undefined })
    } catch {
      update(session, { loading: false, recoveryError: 'recoveryLoadFailed', error: 'loadFailed' })
    }
  }

  async function save(asCopy = false) {
    const session = currentSession()
    const snapshot = latestState.current
    const { saved, error, recoveryPreview } = snapshot
    const draft = asCopy && recoveryPreview ? recoveryPreview : snapshot.draft
    const canWrite = asCopy ? !!recoveryPreview || !!(saved && error) || snapshot.recoveryError === 'recoveryConflict'
      : snapshot.recoveryError !== 'recoveryConflict' && resolveDocumentDraftState(snapshot).canSave
    if (!session || snapshot.loading || !navigation.isFocused() || !draft?.title.trim() || !canWrite || !begin(session, asCopy ? 'saveCopy' : 'save')) return
    if (!asCopy) update(session, { error: null })
    try {
      const retainOtherRecovery = asCopy && session.recovery?.conflicted
      const generation = retainOtherRecovery && repository.draftRecovery && session.recovery
        ? (await repository.draftRecovery.load(session.recovery.cursor.key)).cursor.generation : session.recovery?.cursor.generation
      const cursor = retainOtherRecovery ? undefined : await prepareRecovery(session)
      const recoveryArgs = cursor ? [cursor] as const : [] as const
      const commitCatalog = captureDocumentCatalogSave(repository, asCopy ? undefined : saved?.id)
      const result = saved && !asCopy
        ? await repository.save(saved.id, saved.revision, { title: draft.title, body: draft.body, reviewContext: draft.reviewContext ?? null }, ...recoveryArgs)
        : await repository.create(draft, ...recoveryArgs)
      recoveryCommitted(session, !saved || asCopy)
      commitCatalog(result)
      if (isCurrent(session) && (!saved || asCopy) && generation) {
        // Retain further edits immediately, even while setParams is still pending.
        session.recovery = recoverySession(new DocumentRecoveryCursor(documentRecoveryKey({ id: result.id }), generation, null), null)
      }
      update(session, {
        saved: result, draft: result, initialDraft: snapshot.initialDraft ?? result,
        recoveryPreview: undefined, error: null, recoveryError: null,
        ...((!saved || asCopy) && result.id !== id ? { promotedId: result.id } : {}),
      })
    } catch (reason) {
      failure(session, reason)
      return
    } finally { finish(session) }
    if (Platform.OS === 'ios' && isCurrent(session) && navigation.isFocused()) {
      try { AccessibilityInfo.announceForAccessibilityWithOptions(t('documents.saved'), { queue: true }) }
      catch { /* Unavailable native feedback does not invalidate the save. */ }
    }
  }

  async function reload() {
    const session = currentSession()
    if (!session || !navigation.isFocused() || !saved) return
    if (dirty && !await confirmCurrent(session, { title: t('documents.reload'), message: t('documents.discardMessage'),
      confirmLabel: t('documents.reload'), cancelLabel: t('common.cancel'), tone: 'danger' })) return
    if (!matchesSnapshot(session, draft, saved) || !begin(session, 'reload')) return
    let clearingRecovery = false
    try {
      const latest = await repository.get(saved.id, { signal: session.lifetime.signal })
      if (!latest || !isCurrent(session)) { if (!latest) update(session, { error: 'conflict' }); return }
      clearingRecovery = true
      await discardRecovery(session)
      update(session, { saved: latest, draft: latest, error: null, recoveryError: null })
    } catch (reason) {
      if (reason instanceof DocumentRecoveryConflictError) update(session, { recoveryError: 'recoveryConflict' })
      else update(session, { error: clearingRecovery ? 'reloadFailed' : 'loadFailed' })
    }
    finally { finish(session) }
  }

  async function remove() {
    const session = currentSession()
    if (!session || !saved) return
    if (!await confirmCurrent(session, { title: t('documents.deleteTitle'), message: t('documents.deleteMessage'),
      confirmLabel: t('common.delete'), cancelLabel: t('common.cancel'), tone: 'danger' })) return
    if (!matchesSnapshot(session, draft, saved) || !begin(session, 'delete')) return
    try {
      const cursor = await prepareRecovery(session)
      await repository.remove(saved.id, saved.revision, ...(cursor ? [cursor] as const : [] as const))
      recoveryCommitted(session, true)
    } catch (reason) {
      failure(session, reason)
      return
    } finally { finish(session) }
    removeDeletedDocumentFromCatalog(repository, saved.id)
    if (!isCurrent(session)) return
    update(session, { draft: null, saved: null, initialDraft: null, error: 'notFound', promotedId: undefined })
    const stack = navigation.getState()
    if (!stack?.key || !navigation.isFocused()) return
    const libraryIsCaller = stack.routes[stack.index - 1]?.name === 'documents/index'
    // Retain the library that opened this editor without skipping other callers.
    session.allowLeave = true
    try {
      navigation.dispatch(libraryIsCaller
        ? { type: 'POP', target: stack.key, payload: { count: 1 } }
        : { type: 'REPLACE', target: stack.key, payload: { name: 'documents/index' } })
    }
    finally { session.allowLeave = false }
  }

  async function copyText() {
    if (!currentSession() || !navigation.isFocused()) return
    const { draft, recoveryPreview, savedPreview } = latestState.current
    if (state.savedPreview !== savedPreview) return
    const body = (draft ?? recoveryPreview ?? savedPreview)?.body
    if (!body?.length) return
    if (isWebClipboardWritePending()) return
    await copyFeedback.run(() => writeClipboardText(body))
  }

  function downloadText(download: (body: string, filename: string) => void) {
    const session = currentSession()
    const current = latestState.current
    if (!session || session.confirmation || !navigation.isFocused() || current.loading || !current.draft?.body.length) return
    const { title, body } = current.draft
    const untitled = !current.saved && title === t('documents.untitled')
    try {
      // Dispatch in the user's click, independent of any pending clipboard write.
      download(body, documentMarkdownFilename(untitled ? '' : title))
    } catch {
      dialog.toast({ title: t('messageBubble.multiSelectExportFailed'), tone: 'amber' })
      return
    }
    dialog.toast({ title: t('messageBubble.export'), message: t('messageBubble.multiSelectExportDownloadPrepared'), tone: 'info' })
  }

  async function shareText(share: DocumentMarkdownShare) {
    const session = currentSession()
    const current = latestState.current
    if (Platform.OS === 'web' || !session || session.confirmation || !navigation.isFocused() || current.loading
      || !current.draft?.body.length || shareOperation.current) return
    const { title, body } = current.draft
    const untitled = !current.saved && title === t('documents.untitled')
    const controller = new AbortController()
    shareOperation.current = controller
    setSharing(true)
    try {
      // Export only this click's body, not origin/review material or later edits.
      await share(body, documentMarkdownFilename(untitled ? '' : title), { signal: controller.signal })
      // Dismissing a share sheet is not a receipt from its receiving app.
    } catch {
      if (!controller.signal.aborted && isCurrent(session) && navigation.isFocused()) {
        dialog.toast({ title: t('messageBubble.multiSelectExportFailed'), tone: 'amber' })
      }
    } finally {
      if (shareOperation.current === controller) {
        shareOperation.current = null
        if (sessionRef.current) setSharing(false)
      }
    }
  }

  // Native edits update latestState before the panel renders the new preview.
  function canRequestRevision() {
    const session = currentSession()
    return !!session && !session.confirmation && !latestState.current.operation && matchesSnapshot(session, draft, saved)
  }

  async function acceptRevision(base: DocumentRevisionBase, body: string, sources?: readonly DocumentRevisionSource[]): Promise<boolean> {
    const session = currentSession()
    if (!session || !matchesSnapshot(session, base.draft, base.saved) || !begin(session, 'accept')) return false
    try {
      const reviewContext = sources ? parseDocumentReviewContext({ acceptedAt: Date.now(), title: base.draft.title, body, sources }) : base.draft.reviewContext
      if (base.saved) {
        const current = await repository.get(base.saved.id, { signal: session.lifetime.signal })
        if (!matchesSnapshot(session, base.draft, base.saved)) return false
        if (!current || current.revision !== base.saved.revision) { update(session, { error: 'conflict' }); return false }
      }
      // Acceptance edits only the unsaved draft. The independent Save operation
      // still compares durable revisions and preserves the immutable origin.
      if (body !== base.draft.body || reviewContext !== base.draft.reviewContext) {
        update(session, { draft: { ...base.draft, body, reviewContext }, beforeRevision: base.draft })
      }
      if (sources) dispatchView({ type: 'open-panel', panel: 'sources', sourceTab: 'review' })
      return true
    } catch { update(session, { error: 'loadFailed' }); return false }
    finally { finish(session) }
  }

  function undoRevision() {
    const session = currentSession()
    if (!session || !beforeRevision || !navigation.isFocused() || session.confirmation || latestState.current.operation
      || !matchesSnapshot(session, draft, saved)) return false
    // A fresh identity prevents old actions captured before acceptance from becoming valid again.
    const { error } = latestState.current
    update(session, { draft: { ...beforeRevision }, error: error === 'saveFailed' ? null : error })
    return true
  }

  async function restoreReview() {
    const session = currentSession()
    const review = draft?.reviewContext
    if (!session || !draft || !review || view.panel !== 'sources' || view.sourceTab !== 'review' || activeView.current !== view) return false
    const fields: string[] = []
    if (review.title !== draft.title) fields.push(t('documents.documentTitle'))
    if (review.body !== draft.body) fields.push(t('documents.body'))
    if (!fields.length) return false
    const accepted = t('documents.review.acceptedAt', { time: documentDateLabel(review.acceptedAt, i18n.language) })
    if (!await confirmCurrent(session, {
      title: `${t('taskWorkspace.review')} · ${t('messageFocus.useVersion')}`,
      message: `${accepted}\n${t('maintenanceExperience.restoreActions.replace')}: ${fields.join(' · ')}`,
      confirmLabel: t('documents.revision.accept'), cancelLabel: t('common.cancel'),
    })) return false
    if (activeView.current !== view || !navigation.isFocused() || latestState.current.operation || !matchesSnapshot(session, draft, saved)) return false
    const { error } = latestState.current
    update(session, { draft: { ...draft, title: review.title, body: review.body }, beforeRevision: draft,
      error: error === 'saveFailed' ? null : error })
    return true
  }

  async function removeReview() {
    const session = currentSession()
    if (!session || !draft?.reviewContext) return
    if (!await confirmCurrent(session, { title: t('documents.review.remove'), message: t('documents.review.removeNotice'),
      confirmLabel: t('documents.review.remove'), cancelLabel: t('common.cancel'), tone: 'danger' })) return
    if (!latestState.current.operation && matchesSnapshot(session, draft, saved)) update(session, { draft: { ...draft, reviewContext: undefined } })
  }

  return {
    recoveryPreview: state.scope === scope && !loading ? state.recoveryPreview : undefined,
    savedPreview: state.scope === scope && !loading ? state.savedPreview : undefined,
    createBlank: canCreateBlank ? createBlank : undefined,
    viewSaved: canViewSaved ? viewSaved : undefined,
    id, conversationId, messageId, draft, saved, editDraft, dirty, canSave: canSave && recoveryError !== 'recoveryConflict', saveStatus, loading, error, recoveryError, busy, operation,
    view, dispatchView, preview, changePreview, writingFocused, setWritingFocused,
    bodyInput, bodySelection, bodyScroll, selectBodyText, copyFeedback: { phase: copyPending ? 'pending' as const : copyFeedback.phase },
    save, reload, remove, copyText, downloadText, shareText, sharing, canRequestRevision, acceptRevision, restoreReview, removeReview, returnFromEditor, retryRead,
    undoRevision: beforeRevision ? { run: undoRevision, disabled: busy } : undefined,
    retryRecovery, recoveryRetrying,
  }
}

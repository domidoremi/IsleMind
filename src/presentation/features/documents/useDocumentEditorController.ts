import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { usePreventRemove, type NavigationAction, type NavigationProp, type ParamListBase } from 'expo-router/react-navigation'
import { AccessibilityInfo, BackHandler, Platform } from 'react-native'
import type { TextInput } from '@/components/ui/AppText'
import * as Clipboard from 'expo-clipboard'
import { useTranslation } from 'react-i18next'
import { useActionFeedback } from '@/hooks/useActionFeedback'
import { useIsleDialog } from '@/components/ui/isle'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { useBrowserLeaveGuard, type StageBrowserApproval } from '@/presentation/app-shell/useBrowserLeaveGuard'
import { DocumentConflictError, documentDraftFromMessage, parseDocumentReviewContext, type DocumentDraft, type DocumentRepository, type DocumentRevisionSource, type SavedDocument } from '@/modules/documents'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'
import { useChatStore } from '@/store/chatStore'
import type { DocumentRevisionBase } from './DocumentRevisionPanel'
import { documentEditorViewReducer, INITIAL_DOCUMENT_EDITOR_VIEW } from './documentEditorViewState'
import { resolveDocumentDraftState } from './documentDraftState'

type WebEditorInput = TextInput & Pick<HTMLTextAreaElement, 'selectionStart' | 'selectionEnd' | 'selectionDirection' | 'setSelectionRange' | 'scrollTop'>
type BodySelection = { start: number; end: number; direction?: WebEditorInput['selectionDirection'] }
type EditorRouteParams = { id?: string; conversationId?: string; messageId?: string }
type EditorSearchParams = { [K in keyof EditorRouteParams]: string | string[] }
type EditorScope = EditorRouteParams & { repository: DocumentRepository; invalidLink: boolean }
type EditorOperation = 'save' | 'saveCopy' | 'reload' | 'delete' | 'accept'
type EditorContent = {
  draft: DocumentDraft | null
  saved: SavedDocument | null
  initialDraft: DocumentDraft | null
  loading: boolean
  error: 'invalidLink' | 'loadFailed' | 'notFound' | 'sourceUnavailable' | 'saveFailed' | 'conflict' | null
  operation: EditorOperation | null
  promotedId?: string
}
type EditorState = EditorContent & { scope: EditorScope }
type EditorSession = { scope: EditorScope; lifetime: AbortController; confirming: boolean; allowLeave: boolean }
const emptyContent: EditorContent = { draft: null, saved: null, initialDraft: null, loading: true, error: null, operation: null }

// A browser write (including the clipboard adapter's fallback) cannot be cancelled by unmounting the editor.
let webDocumentCopyPending = false
const documentCopyListeners = new Set<() => void>()
function subscribeDocumentCopy(listener: () => void) {
  documentCopyListeners.add(listener)
  return () => { documentCopyListeners.delete(listener) }
}
function isWebDocumentCopyPending() { return webDocumentCopyPending }
function setWebDocumentCopyPending(pending: boolean) {
  webDocumentCopyPending = pending
  for (const listener of documentCopyListeners) listener()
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
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const navigation = useNavigation<NavigationProp<ParamListBase & { 'documents/edit': EditorRouteParams }, 'documents/edit'>>()
  const params = parseEditorRouteParams(useLocalSearchParams<EditorSearchParams>())
  const { id, conversationId, messageId } = params ?? {}
  const invalidLink = params === null
  const scope = useMemo(() => ({ repository, id, conversationId, messageId, invalidLink }), [repository, id, conversationId, messageId, invalidLink])
  const copyFeedback = useActionFeedback()
  const resetCopyFeedback = copyFeedback.reset
  const [state, setState] = useState<EditorState>(() => ({ scope, ...emptyContent }))
  const latestState = useRef(state)
  // Native events can queue edits and a command before React renders either one.
  const publishState = useCallback((next: EditorState) => {
    const previous = latestState.current
    if (previous.scope !== next.scope || previous.draft?.body !== next.draft?.body) resetCopyFeedback()
    latestState.current = next
    setState(next)
  }, [resetCopyFeedback])
  // Hide the former document immediately, except when adopting our own create/copy result.
  const { draft, saved, initialDraft, loading, error, operation } = state.scope === scope || isPromotion(state, scope) ? state : emptyContent
  const busy = operation !== null
  const copyPending = useSyncExternalStore(subscribeDocumentCopy, isWebDocumentCopyPending, isWebDocumentCopyPending)
  useFocusEffect(useCallback(() => () => {
    if (Platform.OS === 'web') resetCopyFeedback()
  }, [resetCopyFeedback]))
  const [readAttempt, setReadAttempt] = useState(0)
  const sessionRef = useRef<EditorSession | null>(null)
  const [view, dispatchView] = useReducer(documentEditorViewReducer, INITIAL_DOCUMENT_EDITOR_VIEW)
  const preview = view.mode === 'preview'
  const [writingFocused, setWritingFocused] = useState(false)
  const bodyInput = useRef<TextInput>(null)
  const bodySelection = useRef<BodySelection>({ start: 0, end: 0 })
  const bodyScroll = useRef(0)
  const resumeWriting = useRef<{ focus: boolean } | null>(null)
  const { dirty, canSave, status: saveStatus } = resolveDocumentDraftState({ draft, saved, initialDraft })
  useAppUpdateBlocker(loading || dirty || busy || view.panel !== null, 'document-edit')

  useLayoutEffect(() => {
    const session: EditorSession = { scope, lifetime: new AbortController(), confirming: false, allowLeave: false }
    sessionRef.current = session
    const previous = latestState.current
    const promoted = isPromotion(previous, scope)
    if (previous.scope !== scope) publishState(promoted ? { ...previous, scope, promotedId: undefined, operation: null } : { scope, ...emptyContent })
    if (!promoted) {
      dispatchView({ type: 'reset' })
      setWritingFocused(false)
      resumeWriting.current = null
      bodySelection.current = { start: 0, end: 0 }
      bodyScroll.current = 0
    }
    return () => { sessionRef.current = null; session.lifetime.abort() }
  }, [scope, publishState])

  function isCurrent(session: EditorSession) { return sessionRef.current === session }
  function currentSession() { return sessionRef.current?.scope === scope ? sessionRef.current : null }
  function update(session: EditorSession, patch: Partial<EditorContent>) {
    const previous = latestState.current
    if (isCurrent(session) && previous.scope === session.scope) publishState({ ...previous, ...patch })
  }

  useEffect(() => {
    const session = currentSession()
    const previous = latestState.current
    if (!session || isPromotion(previous, scope) || (previous.scope === scope && !previous.loading)) return
    if (scope.invalidLink) { update(session, { error: 'invalidLink', loading: false }); return }
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && isCurrent(session)
    void (async () => {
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
      if (current()) update(session, { error: 'loadFailed' })
    }).finally(() => { if (current()) update(session, { loading: false }) })
    return () => controller.abort()
    // Read only on entry or explicit retry; changing language must not discard an edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, readAttempt])

  // Publish a new ID only after the matching saved state has committed. The
  // screen-scoped action cannot replace the ID of a chat covering this editor.
  const promotedId = state.scope === scope ? state.promotedId : undefined
  useEffect(() => {
    if (promotedId && sessionRef.current?.scope === scope) navigation.setParams({ id: promotedId })
  }, [navigation, promotedId, scope])

  function matchesSnapshot(session: EditorSession, reviewedDraft: DocumentDraft | null, reviewedSaved: SavedDocument | null) {
    const current = latestState.current
    return isCurrent(session) && current.scope === session.scope && current.draft === reviewedDraft && current.saved === reviewedSaved
  }
  async function confirmCurrent(session: EditorSession, options: Parameters<typeof dialog.confirm>[0],
    { draft: reviewedDraft, saved: reviewedSaved }: Pick<EditorContent, 'draft' | 'saved'> = { draft, saved }) {
    if (session.confirming || latestState.current.operation || !matchesSnapshot(session, reviewedDraft, reviewedSaved)) return false
    session.confirming = true
    try {
      const confirmed = await dialog.confirm({ ...options, signal: session.lifetime.signal })
      return confirmed && !latestState.current.operation && matchesSnapshot(session, reviewedDraft, reviewedSaved)
    } catch { return false }
    finally { session.confirming = false }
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
    const confirmed = await confirmCurrent(session, { title: t('documents.discardTitle'),
      message: t(snapshot.saved ? 'documents.discardMessage' : 'documents.discardNewMessage'),
      confirmLabel: t('documents.discard'), cancelLabel: t('common.cancel'), tone: 'danger' }, snapshot)
    if (confirmed && isApproved()) { stageApproval?.(isApproved); action() }
  }

  usePreventRemove(dirty || busy, ({ data }) => {
    void confirmLeave(() => navigation.dispatch(data.action))
  })
  const guardPendingAndroidEdit = useEffectEvent((action: NavigationAction, preventDefault: () => void) => {
    if (dirty || busy || !currentSession()) return
    const current = latestState.current
    if (!current.operation && !resolveDocumentDraftState(current).dirty) return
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
    if (!resolveDocumentDraftState(current).dirty) return false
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
  useBrowserLeaveGuard(dirty || busy, confirmLeave)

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
      if (resume.focus) input.focus()
      const length = latestState.current.draft?.body.length ?? 0
      const start = Math.min(bodySelection.current.start, length)
      const end = Math.min(bodySelection.current.end, length)
      if (Platform.OS === 'web') {
        const element = input as WebEditorInput
        element.setSelectionRange?.(start, end, bodySelection.current.direction)
        element.scrollTop = bodyScroll.current
      } else input.setSelection?.(start, end)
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
    update(session, { error: reason instanceof DocumentConflictError ? 'conflict' : 'saveFailed' })
  }
  function begin(session: EditorSession, operation: EditorOperation) {
    if (!isCurrent(session) || latestState.current.operation || session.confirming) return false
    update(session, { operation })
    return true
  }
  function finish(session: EditorSession) {
    update(session, { operation: null })
  }
  function editDraft(patch: Partial<Pick<DocumentDraft, 'title' | 'body'>>) {
    const session = currentSession()
    const { draft, operation } = latestState.current
    if (session && !operation && draft) update(session, { draft: { ...draft, ...patch } })
  }
  function retryRead() {
    const session = currentSession()
    const { operation, loading, draft } = latestState.current
    if (!session || operation || loading || draft) return
    update(session, { loading: true, error: null })
    setReadAttempt(value => value + 1)
  }

  async function save(asCopy = false) {
    const session = currentSession()
    const snapshot = latestState.current
    const { draft, saved, error } = snapshot
    const canWrite = asCopy ? !!(saved && error) : resolveDocumentDraftState(snapshot).canSave
    if (!session || !draft?.title.trim() || !canWrite || !begin(session, asCopy ? 'saveCopy' : 'save')) return
    if (!asCopy) update(session, { error: null })
    try {
      const result = saved && !asCopy
        ? await repository.save(saved.id, saved.revision, { title: draft.title, body: draft.body, reviewContext: draft.reviewContext ?? null })
        : await repository.create(draft)
      update(session, { saved: result, draft: result, error: null, ...((!saved || asCopy) && result.id !== id ? { promotedId: result.id } : {}) })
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
    if (!session || !saved) return
    if (dirty && !await confirmCurrent(session, { title: t('documents.reload'), message: t('documents.discardMessage'),
      confirmLabel: t('documents.reload'), cancelLabel: t('common.cancel'), tone: 'danger' })) return
    if (!matchesSnapshot(session, draft, saved) || !begin(session, 'reload')) return
    try {
      const latest = await repository.get(saved.id, { signal: session.lifetime.signal })
      update(session, latest ? { saved: latest, draft: latest, error: null } : { error: 'conflict' })
    } catch { update(session, { error: 'loadFailed' }) }
    finally { finish(session) }
  }

  async function remove() {
    const session = currentSession()
    if (!session || !saved) return
    if (!await confirmCurrent(session, { title: t('documents.deleteTitle'), message: t('documents.deleteMessage'),
      confirmLabel: t('common.delete'), cancelLabel: t('common.cancel'), tone: 'danger' })) return
    if (!matchesSnapshot(session, draft, saved) || !begin(session, 'delete')) return
    try {
      await repository.remove(saved.id, saved.revision)
    } catch (reason) {
      failure(session, reason)
      return
    } finally { finish(session) }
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
    const body = latestState.current.draft?.body
    if (!body?.length) return
    if (Platform.OS !== 'web') { await copyFeedback.run(() => Clipboard.setStringAsync(body)); return }
    if (isWebDocumentCopyPending()) return
    await copyFeedback.run(async () => {
      setWebDocumentCopyPending(true)
      // Start inside the activation and never replay a blocked press after the write settles.
      try { return await Clipboard.setStringAsync(body) }
      finally { setWebDocumentCopyPending(false) }
    })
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
      update(session, { draft: { ...base.draft, body, reviewContext } })
      if (sources) dispatchView({ type: 'open-panel', panel: 'sources', sourceTab: 'review' })
      return true
    } catch { update(session, { error: 'loadFailed' }); return false }
    finally { finish(session) }
  }

  async function removeReview() {
    const session = currentSession()
    if (!session || !draft?.reviewContext) return
    if (!await confirmCurrent(session, { title: t('documents.review.remove'), message: t('documents.review.removeNotice'),
      confirmLabel: t('documents.review.remove'), cancelLabel: t('common.cancel'), tone: 'danger' })) return
    if (!latestState.current.operation && matchesSnapshot(session, draft, saved)) update(session, { draft: { ...draft, reviewContext: undefined } })
  }

  return {
    id, conversationId, messageId, draft, saved, editDraft, dirty, canSave, saveStatus, loading, error, busy, operation,
    view, dispatchView, preview, changePreview, writingFocused, setWritingFocused,
    bodyInput, bodySelection, bodyScroll, copyFeedback: { phase: copyPending ? 'pending' as const : copyFeedback.phase },
    save, reload, remove, copyText, acceptRevision, removeReview, returnFromEditor, retryRead,
  }
}

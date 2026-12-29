import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { Keyboard, Platform, StyleSheet, View } from 'react-native'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { resolveComposerInputLineHeight } from './composerLongDraftState'
import { Text, TextInput } from '@/components/ui/AppText'
import { isWebClipboardWritePending, subscribeWebClipboardWrites, writeClipboardText } from '@/platform/native/clipboard'
import { useTranslation } from 'react-i18next'
import { AppIcon, appIconStroke, type AppIconName } from '@/components/ui/AppIcon'
import type { Attachment, CommandReference } from '@/types/chatContracts'
import { classifyAttachmentPickerFailure, pickDocument, pickImage, takePhoto } from '@/services/attachment'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { useAccessibilityFocus } from '@/hooks/useAccessibilityFocus'
import { focusedWebPressTarget } from '@/hooks/useWebRevealFocus'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import type { MotionIntensity } from '@/theme/themeMotion'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IslePressable, useIsleDialog } from '@/components/ui/isle'
import { HighFrameSpinner } from '@/components/ui/HighFrameSpinner'
import { normalizeSearchText } from '@/utils/text'
import { type ChatMultimodalEntry, type ChatMultimodalPolicy } from '@/presentation/features/chat/chatMultimodalPolicy'
import { PRODUCT_MOBILE_COMPOSER_COMPACT_BREAKPOINT, PRODUCT_MOBILE_READING_COLUMN_MAX_WIDTH, resolveProductMobileComposerToolsLayout } from '@/presentation/layout/productMobileLayout'
import { resolveThemeComponentExpression } from '@/theme/themeExpression'
import {
  admitComposerExternalSubmission,
  resolveAppliedInitialDraftKeyAfterSuccessfulSend,
  resolveComposerInitialDraft,
  restoreRejectedComposerAttachments,
  restoreRejectedComposerText,
  type ComposerDraftPresence,
  type ComposerExternalSubmission,
  type ComposerSendResult,
} from './composerDraftState'
import { composerVoiceIsBusy, formatComposerVoiceDuration, type ComposerVoiceState } from './composerVoiceState'
import { useComposerVoiceInput } from './useComposerVoiceInput'
import { useComposerDraftPersistence } from './useComposerDraftPersistence'
import { ChatWorkspaceDraftContext } from './useChatWorkspaceDraftSession'
import { hasTemporaryDraftAttachments, isTemporaryDraftAttachment } from '@/presentation/features/conversations/conversationDraftDocuments'
import { getConversationComposerDraftResetStatus, subscribeConversationComposerDraftReset } from '@/presentation/features/conversations/conversationComposerDraftCommand'
import { usePublishChatContextDraft } from './chatContextDraft'
import { MessageInput, SendButton } from './FloatingComposerSurfaces'
import { ChatComposerThemeSurface } from './theme-surfaces/ChatThemeSurfaces'
import { CodeWorkspaceSheet } from './CodeWorkspaceSheet'
import { SavedDocumentPicker } from './SavedDocumentPicker'
import {
  CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH as COMPOSER_MAX_LENGTH,
  CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT,
  CONVERSATION_TEXT_ATTACHMENT_LIMIT,
  ConversationTextAttachmentLimitError,
  attachmentHasPayload,
  isConversationTextAttachment,
} from '@/modules/conversations'
import { DocumentAttachmentError } from '@/modules/documents'
import { useComposerLongDraftEditor } from './useComposerLongDraftEditor'
import type { ComposerSizeMode } from './composerLongDraftState'
import {
  COMPOSER_INPUT_MIN_HEIGHT,
  COMPOSER_CONTROL_ROW_GAP,
  resolveFloatingComposerGeometry,
  type ComposerActivityState,
} from './floatingComposerGeometry'
export interface ComposerCommand {
  id: string
  label: string
  description?: string
  insertText?: string
  run?: () => void
}

export interface ComposerPresentationState {
  sizeMode: ComposerSizeMode
  activityState: ComposerActivityState
  messageInputHeight: number
}

interface ComposerProps {
  compactEditing?: boolean
  disabled?: boolean
  streaming?: boolean
  pendingNotice?: string
  initialDraft?: string
  initialDraftKey?: string | number
  initialAttachments?: Attachment[]
  restoreInitialDraftIfEmpty?: boolean
  draftPersistenceKey?: string
  externalSubmission?: ComposerExternalSubmission
  commands?: ComposerCommand[]
  references?: CommandReference[]
  multimodalPolicy?: ChatMultimodalPolicy
  utilitiesOpen?: boolean
  utilitiesTriggerRef?: RefObject<View | null>
  showInlineUtilities?: boolean
  showInlineVoice?: boolean
  showCommandAction?: boolean
  placeholder?: string
  leadingAccessory?: ReactNode
  middleAccessory?: ReactNode
  trailingAccessory?: ReactNode
  floatingAccessory?: ReactNode
  bottomAccessory?: ReactNode
  controlActive?: boolean
  onClearPending?: () => void
  onReferenceSelected?: (reference: CommandReference) => void
  onFocus?: () => void
  onBlur?: () => void
  onOpenKnowledge?: () => void
  onRequestCloseUtilities?: () => void
  viewportHeight: number
  horizontalPadding: number
  safeAreaTop: number
  safeAreaBottom: number
  keyboardLift: number
  motion: MotionIntensity
  onComposerPresentationChange?: (state: ComposerPresentationState) => void
  onDraftPresenceChange?: (presence: ComposerDraftPresence) => void
  onStop?: () => void
  onSend: (content: string, attachments: Attachment[], draftSubmissionId?: string, onCommitted?: () => void) => Promise<ComposerSendResult> | ComposerSendResult
  onSendWhileStreaming?: ComposerProps['onSend']
}

const COMPOSER_CONTROL_HIT_SLOP = { top: 8, right: 8, bottom: 8, left: 8 }
const COMPOSER_INPUT_LINE_HEIGHT = 22
const COMPOSER_INPUT_VERTICAL_PADDING = 8
const COMPOSER_DOCK_CONTROL_SIZE = ISLE_MIN_TOUCH_TARGET
const COMPOSER_INPUT_WEB_SCROLLBAR_PROPS = Platform.OS === 'web'
  ? ({ className: 'composer-input-no-scrollbar' } as Record<string, unknown>)
  : undefined

function isUnavailableFile(attachment: Attachment): boolean {
  // Reopened messages keep file metadata; document snapshots and references have their own send path.
  return !isConversationTextAttachment(attachment) && !attachmentHasPayload(attachment)
}

export function Composer({
  compactEditing = false,
  disabled = false,
  streaming = false,
  pendingNotice,
  initialDraft,
  initialDraftKey,
  initialAttachments,
  restoreInitialDraftIfEmpty = false,
  draftPersistenceKey,
  externalSubmission,
  commands = [],
  references = [],
  multimodalPolicy,
  utilitiesOpen = false,
  utilitiesTriggerRef,
  showInlineUtilities = true,
  showInlineVoice = true,
  showCommandAction = true,
  placeholder,
  leadingAccessory,
  middleAccessory,
  trailingAccessory,
  floatingAccessory,
  bottomAccessory,
  controlActive = false,
  onClearPending,
  onReferenceSelected,
  onFocus,
  onBlur,
  onOpenKnowledge,
  onRequestCloseUtilities,
  viewportHeight,
  horizontalPadding,
  safeAreaTop,
  safeAreaBottom,
  keyboardLift,
  motion,
  onComposerPresentationChange,
  onDraftPresenceChange,
  onStop,
  onSend,
  onSendWhileStreaming,
}: ComposerProps) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const clipboardWritePending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  useEffect(() => { setWorkspaceOpen(false) }, [draftPersistenceKey])
  const {
    width: composerWindowWidth,
    fontScale: composerFontScale,
    scale: composerPixelRatio,
  } = useWorkspaceViewport()
  const effectiveInputLineHeight = resolveComposerInputLineHeight(
    colors.design?.semantic.typography.body.lineHeight ?? COMPOSER_INPUT_LINE_HEIGHT,
    composerFontScale,
    Platform.OS === 'android' ? composerPixelRatio : undefined,
  )
  const [content, setRenderedContent] = useState('')
  const [attachments, setRenderedAttachments] = useState<Attachment[]>([])
  const [attachmentBatch, setAttachmentBatch] = useState(0)
  const [missingDocument, setMissingDocument] = useState<Attachment>()
  const [ownsSavedDocumentPicker, setSavedDocumentPickerOwner] = useState<() => boolean>()
  const savedDocumentChangeToPersist = useRef<{ attachment: Attachment; added: boolean } | undefined>(undefined)
  const { restore: restoreSavedDocumentsFocus, cancel: cancelSavedDocumentsFocus } = useAccessibilityFocus()
  useEffect(() => {
    if (Platform.OS === 'android') cancelSavedDocumentsFocus()
    setSavedDocumentPickerOwner(undefined)
    setMissingDocument(undefined)
  }, [cancelSavedDocumentsFocus, draftPersistenceKey])
  const inlineUtilitiesTriggerRef = useRef<View>(null)
  const [attachmentsOpen, setAttachmentsOpen] = useState(false)
  const [focused, setFocused] = useState(false)
  const [sendingDraft, setSendingDraft] = useState(false)
  const [sendingReplay, setSendingReplay] = useState(false)
  const sending = sendingDraft || sendingReplay
  const sendingRef = useRef(false)
  const attachmentSelectionRef = useRef<{ controller: AbortController; signal: AbortSignal } | null>(null)
  const attachmentPickerOwnerRef = useRef<(() => boolean) | null>(null)
  const [ownsAttachmentPicker, setAttachmentPickerOwner] = useState<() => boolean>()
  const pickingAttachment = ownsAttachmentPicker?.() === true
  const documentAdmissionRef = useRef<{ files: readonly Attachment[]; isCurrent: () => boolean } | null>(null)
  const currentDocumentAdmission = useCallback(() => {
    const pending = documentAdmissionRef.current
    return pending?.isCurrent() ? pending : null
  }, [])
  const documentAdmission = sendingDraft ? currentDocumentAdmission() : null
  const [consumedDraftKey, setConsumedDraftKey] = useState<string | number | undefined>(undefined)
  const [appliedInitialDraftKey, setAppliedInitialDraftKey] = useState<string | number | undefined>(undefined)
  const workspace = useContext(ChatWorkspaceDraftContext)
  const consumeWorkspaceDraft = workspace?.consumeQuickStartDraft
  const {
    ready: draftReady,
    documentSendPending,
    claimDocumentSend,
    resetPending: draftResetPending,
    restoreFailed: draftRestoreFailed,
    documentSaveFailed,
    webDraftSaveFailed,
    webDraftConflict,
    deferredDraftWaiting,
    restoringDeferredDraft,
    pendingDeferredRestore,
    retryRestore: retryDraftRestore,
    retryDraftSave,
    captureOwner: captureDraftOwner,
    captureUnchangedDraft,
    captureOwnerSignal: captureDraftOwnerSignal,
    readCurrentContent,
    setCurrentContent: setContent,
    appendTranscript,
    hasPendingAppend,
    rebasePendingAppend,
    readCurrentAttachments,
    setCurrentAttachments: setAttachments,
    markChanged: markDraftChanged,
    markAttachmentsChanged: markDraftAttachmentsChanged,
    flush: flushDraft,
    flushDocumentEdit,
    beginSubmission: beginDraftSubmission,
  } = useComposerDraftPersistence({
    persistenceKey: draftPersistenceKey,
    content,
    attachments,
    sending: sendingDraft,
    setContent: setRenderedContent,
    setAttachments: setRenderedAttachments,
  })
  const persistSavedDocumentEditsImmediately = (Platform.OS === 'android' || Platform.OS === 'web') && !!draftPersistenceKey
  useLayoutEffect(() => {
    const change = savedDocumentChangeToPersist.current
    savedDocumentChangeToPersist.current = undefined
    // Persist explicit document changes once the attachment state commits, without the typing debounce.
    if (change && draftReady && attachments.includes(change.attachment) === change.added) void flushDocumentEdit(content, attachments)
  }, [attachments, content, draftReady, flushDocumentEdit])
  const draftEditingLocked = !!documentAdmission || restoringDeferredDraft
  const isDraftEditingLocked = () => !!currentDocumentAdmission() || !!pendingDeferredRestore()
  const contextTextAttachments = useMemo(() => attachments.filter(isConversationTextAttachment), [attachments])
  const removeDraftAttachment = useCallback((attachment: Attachment) => {
    const current = readCurrentAttachments()
    if (!current.includes(attachment)) return false
    const temporaryOnly = isTemporaryDraftAttachment(attachment)
    markDraftAttachmentsChanged(temporaryOnly)
    if (!temporaryOnly && persistSavedDocumentEditsImmediately) {
      savedDocumentChangeToPersist.current = { attachment, added: false }
    }
    setAttachments(current.filter(item => item !== attachment))
    return true
  }, [markDraftAttachmentsChanged, persistSavedDocumentEditsImmediately, readCurrentAttachments, setAttachments])
  const removeContextTextAttachment = useCallback((attachment: Attachment) => {
    // A press can arrive before the send or reset lock renders.
    if (sendingRef.current || getConversationComposerDraftResetStatus().pending) return false
    // A stale review must not remove a newly selected attachment with the same ID.
    return isConversationTextAttachment(attachment) && removeDraftAttachment(attachment)
  }, [removeDraftAttachment])
  const editor = useComposerLongDraftEditor({
    value: content,
    readCurrentContent,
    onValueChange: setContent,
    markDraftChanged,
    lineHeight: effectiveInputLineHeight,
    verticalPadding: COMPOSER_INPUT_VERTICAL_PADDING * 2,
  })
  const appendVoiceTranscript = useCallback((transcript: string) => {
    const restoring = pendingDeferredRestore()
    if (!restoring) return appendTranscript(transcript)
    const isCurrent = captureDraftOwner()
    void restoring.then(() => { if (isCurrent()) appendTranscript(transcript) })
  }, [appendTranscript, captureDraftOwner, pendingDeferredRestore])
  const voiceInput = useComposerVoiceInput({
    enabled: !disabled && isMultimodalEntryAvailable('voice'),
    onTranscript: appendVoiceTranscript,
  })
  const cancelVoiceInput = voiceInput.cancel
  const resetDraftEditor = editor.resetDraft
  useEffect(() => subscribeConversationComposerDraftReset(() => {
    resetDraftEditor()
    void cancelVoiceInput()
  }), [cancelVoiceInput, resetDraftEditor])
  const recording = voiceInput.state.phase === 'recording'
  const voiceBusy = composerVoiceIsBusy(voiceInput.state)
  // First sends replace the editor. Retained sends lock it until the user or storage responds.
  function retainsDraftOnSend(files: readonly Attachment[]) {
    return !!(streaming && onSendWhileStreaming) || files.some(item => item.savedDocumentId !== undefined)
  }
  const setupDraft = draftPersistenceKey === '__setup__'
  const sendBusy = sending || documentSendPending
  const voiceStartLocked = (setupDraft && sendBusy) || draftEditingLocked
  const waitingForVoice = (recording || voiceBusy) && (setupDraft || retainsDraftOnSend(attachments))
  function handleVoicePress() {
    if (recording) void voiceInput.stop()
    else if (!isDraftEditingLocked() && (!setupDraft || (!sendBusy && !sendingRef.current))) void voiceInput.begin()
  }
  function handleVoiceRetry() {
    if (isDraftEditingLocked() || (setupDraft && (sendBusy || sendingRef.current))) return
    if (voiceInput.canRetryTranscription) void voiceInput.retry()
    else handleVoicePress()
  }
  const voiceHardUnavailable = voiceInput.state.phase === 'error' && (
    voiceInput.state.kind === 'unavailable' ||
    voiceInput.state.kind === 'web-insecure' ||
    voiceInput.state.kind === 'web-unsupported'
  )
  const voiceControlDisabled = !recording && (
    disabled ||
    voiceStartLocked ||
    !isMultimodalEntryAvailable('voice') ||
    voiceBusy ||
    voiceInput.canRetryTranscription ||
    voiceInput.state.phase === 'success' ||
    voiceHardUnavailable
  )
  const hasUnavailableFiles = attachments.some(isUnavailableFile)
  const blockedAttachmentEntry = attachments.find((attachment) => attachmentHasPayload(attachment) && !isMultimodalEntryAvailable(attachment.type === 'image' ? 'image' : 'file'))
  const blockedAttachmentPolicy = blockedAttachmentEntry
    ? multimodalEntryPolicy(blockedAttachmentEntry.type === 'image' ? 'image' : 'file')
    : null
  const draftCharacterCount = content.length
  const draftOverLimit = draftCharacterCount > COMPOSER_MAX_LENGTH
  const draftExcessCharacters = Math.max(0, draftCharacterCount - COMPOSER_MAX_LENGTH)
  const hasSendableDraft = !!content.trim() || attachments.length > 0
  const hasBlockedAttachment = !!blockedAttachmentPolicy
  usePublishChatContextDraft({ ready: draftReady, text: content, attachmentCount: attachments.length, captureUnchangedDraft,
    // Stopping the reply can dispatch a queued send. Finish pending input and handoffs before a history edit.
    historyEditBusy: sendBusy || draftEditingLocked || recording || voiceBusy || pickingAttachment
      || !!(workspace?.intentDraft || workspace?.pendingStreamingMessage || workspace?.quickStartDraft),
    textAttachments: contextTextAttachments,
    removeTextAttachment: draftReady && !disabled && !sending && !draftResetPending ? removeContextTextAttachment : undefined })
  const draftReadyToSubmit = draftReady && !pickingAttachment && !hasBlockedAttachment && !hasUnavailableFiles
  const hasRestoredSendableDraft = draftReadyToSubmit && hasSendableDraft && !draftOverLimit
  const canSend = !disabled && !sendBusy && !waitingForVoice && hasRestoredSendableDraft
  const showStopAction = !disabled && !sendBusy && streaming && !hasRestoredSendableDraft
  const canPickSavedDocument = draftReady && !disabled && !sending
    && contextTextAttachments.length < CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT
  const draftResetHint = draftResetPending ? t('chat.draftResetting') : undefined
  const draftRestoreHint = draftResetHint ?? (draftReady ? undefined : t(draftRestoreFailed ? 'chat.draftRestoreFailed' : 'chat.draftRestoring'))
  const draftStatusVisible = draftOverLimit || hasBlockedAttachment
  const draftStatusLabel = attachments.length > 0
    ? t('chat.composerDraftStatusWithAttachments', {
      count: draftCharacterCount,
      limit: COMPOSER_MAX_LENGTH,
      attachments: attachments.length,
    })
    : t('chat.composerDraftStatus', {
      count: draftCharacterCount,
      limit: COMPOSER_MAX_LENGTH,
    })
  const draftWarningLabel = draftOverLimit
    ? t('chat.composerDraftExceeded', { count: draftExcessCharacters })
    : blockedAttachmentPolicy
      ? multimodalUnavailableMessage(blockedAttachmentPolicy.entry)
      : ''
  const draftAccessibilityValue = draftStatusVisible
    ? { text: draftWarningLabel ? `${draftStatusLabel}. ${draftWarningLabel}` : draftStatusLabel }
    : undefined
  const trigger = getActiveTrigger(content)
  const hasCommands = commands.length > 0
  const showInlineCommand = showCommandAction && hasCommands
  const commandMatches = trigger?.type === 'command' ? filterCommands(commands, trigger.query).slice(0, 6) : []
  const referenceMatches = trigger?.type === 'reference' ? filterReferences(references, trigger.query).slice(0, 8) : []
  const showCommandPanel = !documentAdmission && !!trigger && (
    trigger.type === 'command' ? hasCommands : referenceMatches.length > 0 || trigger.query.length === 0
  )
  useAppUpdateBlocker(hasSendableDraft || focused || controlActive || sending || streaming || recording || voiceBusy || pickingAttachment
    || workspaceOpen || attachmentsOpen || utilitiesOpen || showCommandPanel, 'composer')
  const activityState: ComposerActivityState =
    sending || showStopAction
      ? 'sending'
      : focused || controlActive
        ? hasSendableDraft
          ? 'typing'
          : 'focused'
        : 'idle'
  const multilineInput = true
  const composerGeometry = resolveFloatingComposerGeometry({
    compactEditing,
    viewportWidth: composerWindowWidth,
    viewportHeight,
    horizontalPadding,
    readingColumnMaxWidth: PRODUCT_MOBILE_READING_COLUMN_MAX_WIDTH,
    safeAreaTop,
    safeAreaBottom,
    keyboardLift,
    measuredContentHeight:
      editor.sizeState.lastValidContentHeight || COMPOSER_INPUT_MIN_HEIGHT,
    lineHeight: effectiveInputLineHeight,
    verticalPadding: COMPOSER_INPUT_VERTICAL_PADDING * 2,
    visualLineCount: editor.visualLineCount,
    minimumMessageAreaHeight: 180,
    sizeMode: editor.sizeMode,
    activityState,
  })
  const wrapWebControls = Platform.OS === 'web' && !!leadingAccessory && composerGeometry.controlsStacked
  const stackControlRow = composerGeometry.controlsStacked && !wrapWebControls
  const fieldRadius = colors.ui.radius.field
  const chipRadius = colors.ui.radius.controlLarge
  const compactControlRadius = colors.ui.radius.controlMiddle
  const subtleBorderWidth = colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  // Inner panels embedded in the glass composer must use the translucent
  // floating material, never the chrome tint — a solid tint inside the lens
  // reads as a white rectangle.
  const raisedSurface = colors.ui.liquidGlass
    ? colors.design?.semantic.surface.floating.background ?? colors.ui.semantic.chrome.background
    : colors.ui.semantic.surface.base
  const raisedBorder = colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border
  const chipSurface = colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.base
  const chipBorder = colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border
  const attachmentExpression = resolveThemeComponentExpression(canonicalThemeId, 'attachment')
  const attachmentGrammar = attachmentExpression.motion
  const compactComposer = composerWindowWidth < PRODUCT_MOBILE_COMPOSER_COMPACT_BREAKPOINT
  const attachmentLabelMaxWidth = Math.max(108, Math.min(compactComposer ? 132 : 180, composerWindowWidth * 0.42))
  const utilityControlWidth = COMPOSER_DOCK_CONTROL_SIZE
  // Keep the send surface mounted in every state so the disabled state remains
  // discoverable and can animate continuously into Send/Sending/Stop.
  const showSendAction = true
  const toolsLayout = resolveProductMobileComposerToolsLayout(composerWindowWidth, {
    entryCount: 6 + (hasCommands ? 1 : 0) + (onOpenKnowledge ? 1 : 0),
    unavailableEntryCount: (multimodalPolicy?.unavailableCount ?? 0) + (multimodalPolicy?.generationUnavailableCount ?? 0),
  })

  useEffect(() => {
    onDraftPresenceChange?.(!draftReady ? 'loading' : hasSendableDraft ? 'draft' : 'empty')
  }, [draftReady, hasSendableDraft, onDraftPresenceChange])

  useEffect(() => {
    onComposerPresentationChange?.({
      sizeMode: editor.sizeMode,
      activityState,
      messageInputHeight: composerGeometry.messageInputHeight,
    })
  }, [
    activityState,
    composerGeometry.messageInputHeight,
    editor.sizeMode,
    onComposerPresentationChange,
  ])

  useEffect(() => {
    if (keyboardLift <= 0) editor.notifyKeyboardHide()
  }, [keyboardLift])

  useEffect(() => {
    if (!draftReady || sending || pendingDeferredRestore()) return
    const decision = resolveComposerInitialDraft({
      initialDraft,
      initialDraftKey,
      initialAttachments,
      consumedDraftKey,
      restoreInitialDraftIfEmpty,
      currentContent: content,
      currentAttachmentCount: attachments.length,
    })
    if (decision.kind === 'ignore') return
    if (decision.kind === 'preserve-current') return

    markDraftChanged()
    setConsumedDraftKey(decision.draftKey)
    setContent(decision.content)
    if (decision.attachments.length > 0) {
      // A handoff can reuse file IDs. Retire outstanding selections and queued button presses together.
      attachmentSelectionRef.current?.controller.abort()
      setAttachmentBatch(batch => batch + 1)
      markDraftAttachmentsChanged()
      setAttachments(decision.attachments)
    }
    setAppliedInitialDraftKey(decision.draftKey)
    // Hand the draft to the existing persistence owner before consuming the
    // workspace handoff, including when navigation immediately unmounts us.
    void flushDraft(decision.content, decision.attachments.length ? decision.attachments : attachments)
    consumeWorkspaceDraft?.(decision.draftKey)
  }, [attachments, consumedDraftKey, content, initialAttachments, initialDraft, initialDraftKey, markDraftAttachmentsChanged, markDraftChanged,
    restoreInitialDraftIfEmpty, draftReady, sending, flushDraft, consumeWorkspaceDraft, pendingDeferredRestore, setAttachments])

  const sendMessage = useCallback((text: string, files: Attachment[], draftSubmissionId?: string) => {
    if (streaming && onSendWhileStreaming) {
      return draftSubmissionId ? onSendWhileStreaming(text, files, draftSubmissionId) : onSendWhileStreaming(text, files)
    }
    return draftSubmissionId ? onSend(text, files, draftSubmissionId) : onSend(text, files)
  }, [onSend, onSendWhileStreaming, streaming])

  const showSendFailure = useCallback((error: unknown, files: Attachment[], replay = false) => {
    if (error instanceof Error && error.message === 'streaming_draft_already_pending') {
      dialog.toast({ title: t('chat.streamingDraftAlreadyPending'), tone: 'warning', dedupeKey: 'streaming-draft-pending' })
    } else if (error instanceof Error && error.message === 'streaming_guide_unavailable') {
      dialog.toast({ title: t('chat.guideUnavailable'), tone: 'warning', dedupeKey: 'streaming-guide-unavailable' })
    } else if (error instanceof Error && error.message === 'composer_queue_not_saved') {
      dialog.toast({ title: t('chat.streamingQueueNotSaved'), tone: 'danger', dedupeKey: 'streaming-queue-not-saved' })
    } else if (error instanceof Error && error.message === 'composer_submission_not_saved') {
      dialog.toast({ title: t('chat.sendFailed'), message: t('chat.sendFailedMessage'), tone: 'danger', dedupeKey: 'composer-submission-not-saved' })
    } else if (error instanceof ConversationTextAttachmentLimitError) {
      dialog.toast({ title: t('chat.savedDocuments.totalTooLarge', { count: CONVERSATION_TEXT_ATTACHMENT_LIMIT }),
        tone: 'warning', dedupeKey: 'saved-document-total-too-large' })
    } else if (error instanceof DocumentAttachmentError) {
      if (error.reason === 'missing') setMissingDocument(files.find(item => item.savedDocumentId === error.documentId))
      dialog.toast({ title: error.message, tone: 'danger', dedupeKey: `saved-document-send-${error.reason}` })
    } else if (files.some(isConversationTextAttachment)) {
      dialog.toast({ title: t('chat.savedDocuments.captureFailed'), tone: 'danger', dedupeKey: 'saved-document-send-failed' })
    } else if (replay) {
      dialog.toast({ title: t('chat.sendFailed'), message: t('chat.sendFailedMessage'), tone: 'danger', dedupeKey: 'repair-replay-send-failed' })
    }
  }, [dialog, t])

  useEffect(() => {
    const submission = admitComposerExternalSubmission(externalSubmission,
      draftReady && !disabled && !sending && !sendingRef.current && !getConversationComposerDraftResetStatus().pending)
    if (!submission) return
    if (!submission.content.trim() || submission.content.length > COMPOSER_MAX_LENGTH) {
      showSendFailure(undefined, [], true)
      submission.onSettled(false)
      return
    }
    sendingRef.current = true
    setSendingReplay(true)
    void (async () => {
      let accepted = false
      try {
        // The repair request owns its prompt; it must never send or clear the editor's draft.
        accepted = await sendMessage(submission.content, []) !== false
      } catch (error) {
        if (submission.isCurrent()) showSendFailure(error, [], true)
      } finally {
        sendingRef.current = false
        setSendingReplay(false)
        submission.onSettled(accepted)
      }
    })()
  }, [disabled, draftReady, externalSubmission, sending, sendMessage, showSendFailure])

  function multimodalEntryPolicy(entry: ChatMultimodalEntry) {
    return multimodalPolicy?.entries[entry]
  }

  function isMultimodalEntryAvailable(entry: ChatMultimodalEntry): boolean {
    return multimodalEntryPolicy(entry)?.available !== false
  }

  function multimodalUnavailableMessage(entry: ChatMultimodalEntry): string {
    const policy = multimodalEntryPolicy(entry)
    return policy?.reasonKey
      ? t(policy.reasonKey, policy.reasonParams)
      : t('chat.multimodalUnavailableGeneric')
  }

  function sendButtonAccessibilityHint(): string {
    if (showStopAction) return t('chat.stopGeneratingAccessibilityHint')
    if (sendBusy) return t('chat.sendingAccessibilityHint')
    if (disabled) return t('chat.sendMessageUnavailableAccessibilityHint')
    if (draftRestoreHint) return draftRestoreHint
    if (pickingAttachment) return t('chat.attachmentPickerPending')
    if (waitingForVoice) return t('chat.finishVoiceInputBeforeSend')
    if (hasUnavailableFiles) return t('chat.composerReselectAttachments')
    if (draftWarningLabel) return draftWarningLabel
    if (!hasSendableDraft) return t('chat.sendMessageEmptyAccessibilityHint')
    return t(streaming ? 'chat.keepTypingAccessibilityHint' : 'chat.sendMessageAccessibilityHint')
  }

  function multimodalAccessibilityHint(entry: ChatMultimodalEntry, fallbackKey: string): string {
    return isMultimodalEntryAvailable(entry) ? t(fallbackKey) : multimodalUnavailableMessage(entry)
  }

  function captureAttachmentSelection() {
    // Share one signal until the draft owner or its attachment list is replaced.
    if (!attachmentSelectionRef.current || attachmentSelectionRef.current.signal.aborted) {
      const controller = new AbortController()
      const signal = AbortSignal.any([captureDraftOwnerSignal(), controller.signal])
      attachmentSelectionRef.current = { controller, signal }
    }
    const { signal } = attachmentSelectionRef.current
    return { signal, isCurrent: () => !signal.aborted }
  }

  async function addAttachment(entry: ChatMultimodalEntry, picker: (signal: AbortSignal) => Promise<Attachment | null>) {
    if (!isMultimodalEntryAvailable(entry) || attachmentPickerOwnerRef.current?.()) return
    const { signal, isCurrent } = captureAttachmentSelection()
    if (!isCurrent()) return
    attachmentPickerOwnerRef.current = isCurrent
    setAttachmentPickerOwner(() => isCurrent)
    try {
      let attachment: Attachment | null
      try {
        attachment = await picker(signal)
      } finally {
        if (attachmentPickerOwnerRef.current === isCurrent) {
          attachmentPickerOwnerRef.current = null
          if (isCurrent()) setAttachmentPickerOwner(undefined)
        }
      }
      const restoring = pendingDeferredRestore()
      if (restoring) await restoring
      if (attachment && isCurrent()) {
        // Local pickers report bytes actually read. Saved document references use a separate path.
        if (attachment.size === 0) {
          dialog.toast({ title: t('chat.attachmentEmpty'), tone: 'warning', replaceKey: 'chat-attachment-picker-failed' })
          return
        }
        markDraftAttachmentsChanged(isTemporaryDraftAttachment(attachment))
        setAttachments((items) => [...items, attachment])
      }
    } catch (error) {
      if (!isCurrent()) return
      const reason = classifyAttachmentPickerFailure(error)
      dialog.toast({
        title: t('chat.attachmentPickerFailed'),
        message: reason === 'too-large' ? t('chat.fileTooLarge20')
          : reason === 'unsupported-type' && (entry === 'image' || entry === 'camera') ? t('chat.attachmentImageRequired')
          : t('chat.attachmentPickerFailedMessage'),
        tone: 'danger',
        replaceKey: 'chat-attachment-picker-failed',
      })
    }
  }

  function closeSavedDocuments(attached = false) {
    setSavedDocumentPickerOwner(undefined)
    const toolsTrigger = () => utilitiesTriggerRef?.current ?? inlineUtilitiesTriggerRef.current
    if (Platform.OS === 'web') restoreSavedDocumentsFocus(() => attached ? editor.inputRef.current : toolsTrigger(), true)
    else if (Platform.OS === 'android' && !attached) restoreSavedDocumentsFocus(toolsTrigger, true)
  }

  function selectSavedDocument(attachment: Attachment) {
    if (!ownsSavedDocumentPicker?.() || getConversationComposerDraftResetStatus().pending
      || !canPickSavedDocument || isDraftEditingLocked() || !attachment.savedDocumentId) return
    const current = readCurrentAttachments()
    if (current.filter(isConversationTextAttachment).length >= CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT
      || current.some(item => item.savedDocumentId === attachment.savedDocumentId)) return
    markDraftAttachmentsChanged()
    if (persistSavedDocumentEditsImmediately) savedDocumentChangeToPersist.current = { attachment, added: true }
    setAttachments([...current, attachment])
    closeSavedDocuments(true)
  }

  function closeUtilities() {
    setAttachmentsOpen(false)
    onRequestCloseUtilities?.()
  }

  function openSavedDocuments() {
    if (!canPickSavedDocument) return
    if (Platform.OS === 'android') cancelSavedDocumentsFocus()
    closeUtilities()
    Keyboard.dismiss()
    const { isCurrent } = captureAttachmentSelection()
    setSavedDocumentPickerOwner(() => isCurrent)
  }

  function openCommandEntry() {
    if (isDraftEditingLocked()) return
    closeUtilities()
    markDraftChanged()
    setContent((value) => value.trim() ? `${value} /` : '/')
  }

  function openKnowledge() {
    closeUtilities()
    onOpenKnowledge?.()
  }

  async function submit() {
    if (!draftReadyToSubmit || disabled || sending || sendingRef.current || pendingDeferredRestore() || getConversationComposerDraftResetStatus().pending) return
    // A picker or the microphone can start before the disabled Send button renders.
    if (attachmentPickerOwnerRef.current?.()) return
    const isCurrentDraft = captureDraftOwner()
    if (!isCurrentDraft()) return
    // Native typing updates both immediately. A transcript or excerpt may not be visible yet.
    const text = readCurrentContent()
    if (hasPendingAppend() || text !== editor.currentText()) return
    const files = readCurrentAttachments()
    if (text.length > COMPOSER_MAX_LENGTH || (!text.trim() && files.length === 0) || files.some(isUnavailableFile)) return
    const retainDraft = retainsDraftOnSend(files)
    if ((setupDraft || retainDraft) && (waitingForVoice || voiceInput.isActive())) return
    const releaseDocumentSend = retainDraft ? claimDocumentSend(text, files) : undefined
    if (releaseDocumentSend === null) return
    setMissingDocument(undefined)
    const recovery = retainDraft ? null : editor.captureSendRecovery()
    const submission = beginDraftSubmission(text, files, retainDraft)
    const directWorkspace = !retainDraft ? workspace : null
    const releaseSubmission = directWorkspace?.holdDirectSubmission?.()
    let committed = false
    const confirmSubmission = () => {
      committed = true
      void submission?.retire()
      releaseSubmission?.()
    }
    const restoreUnsentDraft = () => {
      if (committed) return false
      if (!recovery) {
        if (!isCurrentDraft()) return false
        // Retain the unchanged editor and save it again as an ordinary draft.
        markDraftChanged()
        return true
      }
      // Even a later edit that was cleared can replace the original draft after navigation.
      if (directWorkspace && submission?.hasLaterEdit()) {
        editor.completeSuccessfulSend()
        directWorkspace.applyQuickStartDraft(text, files, true)
        return isCurrentDraft()
      }
      if (!isCurrentDraft()) {
        // Discard the old recovery snapshot; the current owner already loads its own draft.
        editor.completeSuccessfulSend()
        return false
      }
      const restoredText = restoreRejectedComposerText(readCurrentContent(), text)
      editor.restoreRejectedSend(recovery, restoredText)
      if (files.length) markDraftAttachmentsChanged(files.every(isTemporaryDraftAttachment))
      setAttachments(current => restoreRejectedComposerAttachments(current, files))
      return true
    }
    sendingRef.current = true
    if (retainDraft) documentAdmissionRef.current = { files, isCurrent: isCurrentDraft }
    setSendingDraft(true)
    if (!retainDraft) {
      editor.beginOptimisticSend()
      setAttachments([])
    }
    try {
      // Save the identity before its user message can commit in the other store.
      if (submission && (!await submission.saved || !isCurrentDraft())) throw new Error('composer_submission_not_saved')
      const result = releaseSubmission && submission
        ? await onSend(text, files, submission.id, confirmSubmission)
        : await sendMessage(text, files, submission?.id)
      if (result === false) {
        restoreUnsentDraft()
        return
      }
      const retirement = result === 'queued' ? result : undefined
      if (retainDraft && !isCurrentDraft()) {
        void submission?.retire(retirement)
        return
      }
      if (retainDraft) {
        editor.beginOptimisticSend()
        setAttachments(current => current.filter(item => !files.includes(item)))
      }
      if (result === 'steered') dialog.toast({ title: t('agentTasks.steered'), tone: 'success' })
      editor.completeSuccessfulSend()
      const nextAppliedInitialDraftKey =
        resolveAppliedInitialDraftKeyAfterSuccessfulSend(
          appliedInitialDraftKey,
          initialDraftKey,
        )
      if (nextAppliedInitialDraftKey !== appliedInitialDraftKey) {
        setAppliedInitialDraftKey(nextAppliedInitialDraftKey)
      }
      if (!committed) void submission?.retire(retirement)
    } catch (error) {
      if (restoreUnsentDraft()) showSendFailure(error, files)
    } finally {
      documentAdmissionRef.current = null
      submission?.release()
      releaseSubmission?.()
      releaseDocumentSend?.()
      sendingRef.current = false
      setSendingDraft(false)
    }
  }

  async function copyEntireDraft() {
    if (Platform.OS === 'web' && isWebClipboardWritePending()) return
    const ownsDraft = captureDraftOwner()
    if (!ownsDraft()) return
    const text = readCurrentContent()
    const isCurrent = () => ownsDraft() && readCurrentContent() === text
    try {
      const copied = await writeClipboardText(text)
      if (!isCurrent()) return
      if (!copied) throw new Error('Clipboard write failed')
      dialog.toast({
        title: t('common.copied'),
        tone: 'mint',
        durationMs: 1600,
        dedupeKey: 'composer-draft-copied',
      })
    } catch {
      if (!isCurrent()) return
      dialog.toast({
        title: t('common.copyFailed'),
        tone: 'danger',
        durationMs: 2200,
        dedupeKey: 'composer-draft-copy-failed',
      })
    } finally {
      if (isCurrent()) requestAnimationFrame(() => { if (isCurrent()) editor.inputRef.current?.focus() })
    }
  }

  async function confirmClearDraftText() {
    if (isDraftEditingLocked()) return
    const isCurrent = captureUnchangedDraft()
    const confirmed = await dialog.confirm({
      title: t('chat.composerClearTextTitle'),
      message: t('chat.composerClearTextMessage'),
      tone: 'danger',
      confirmLabel: t('chat.composerClearText'),
      cancelLabel: t('common.cancel'),
    })
    if (!isCurrent() || isDraftEditingLocked()) return
    if (confirmed) {
      editor.clearText()
    } else {
      editor.refocus()
    }
  }

  function replaceActiveToken(next: string) {
    if (!trigger || isDraftEditingLocked() || readCurrentContent() !== content) return false
    editor.applyToolText(content.slice(0, trigger.start) + next)
    return true
  }

  function applyCommand(command: ComposerCommand) {
    if (replaceActiveToken(command.run ? '' : command.insertText ?? '')) command.run?.()
  }

  function applyReference(reference: CommandReference) {
    if (replaceActiveToken(`@${reference.label}`)) onReferenceSelected?.(reference)
  }

  function insertWorkspacePath(path: string) {
    if (isDraftEditingLocked()) return
    const current = readCurrentContent()
    const next = current + (current && !current.endsWith('\n') ? '\n' : '') + path
    if (next.length > COMPOSER_MAX_LENGTH) {
      dialog.toast({ title: t('chat.workspaceDraftFull'), tone: 'amber' })
      return
    }
    editor.applyToolText(next, current)
    setWorkspaceOpen(false)
    onRequestCloseUtilities?.()
    editor.refocus()
  }

  return (
    <ChatComposerThemeSurface themeId={canonicalThemeId} colors={colors} horizontalPadding={horizontalPadding} focused={focused}>
      <View style={{ width: '100%', position: 'relative', backgroundColor: 'transparent' }}>
      {attachments.length ? (
        <View key={attachmentBatch} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 12, paddingTop: 10 }}>
          {attachments.map((item) => {
            const removeDisabled = draftResetPending || (!draftReady && !isTemporaryDraftAttachment(item)) || !!documentAdmission?.files.includes(item)
            const missing = item === missingDocument
            const unavailable = isUnavailableFile(item)
            const identity = item.savedDocumentId && attachments.some(other => other.savedDocumentId
              && other.savedDocumentId !== item.savedDocumentId && other.name === item.name) ? item.savedDocumentId : undefined
            return <IslePressable
              key={item.id}
              disabled={removeDisabled}
              onPress={() => {
                if (removeDisabled || getConversationComposerDraftResetStatus().pending || currentDocumentAdmission()?.files.includes(item)) return
                removeDraftAttachment(item)
              }}
              accessibilityRole="button"
              accessibilityLabel={t(missing ? 'chat.savedDocuments.removeMissingAttachment' : 'chat.removeAttachment', {
                name: unavailable ? `${item.name} · ${t('chat.attachmentUnavailable')}` : identity ? `${item.name} · ${identity}` : item.name,
              })}
              accessibilityHint={removeDisabled ? draftRestoreHint ?? t('chat.sendingAccessibilityHint') : t('chat.removeAttachmentAccessibilityHint', { name: item.name })}
              accessibilityState={{ disabled: removeDisabled }}
              style={{ minHeight: ISLE_MIN_TOUCH_TARGET, justifyContent: 'center' }}
            >
              <View
                testID={`composer-attachment-${canonicalThemeId}`}
                style={{
                  position: 'relative',
                  paddingHorizontal: attachmentGrammar === 'precision' ? 2 : 10,
                  minHeight: attachmentGrammar === 'precision' ? 26 : 30,
                  borderRadius: attachmentGrammar === 'precision' ? 0 : attachmentGrammar === 'organic' ? 12 : attachmentGrammar === 'material' ? 8 : chipRadius,
                  backgroundColor: attachmentGrammar === 'precision' ? 'transparent' : chipSurface,
                  borderWidth: attachmentExpression.border === 'none' ? 0 : attachmentGrammar === 'precision' ? 0 : subtleBorderWidth,
                  borderBottomWidth: attachmentGrammar === 'precision' ? StyleSheet.hairlineWidth : undefined,
                  borderColor: chipBorder,
                  justifyContent: 'center',
                  shadowColor: attachmentGrammar === 'fluid' || attachmentGrammar === 'organic' ? colors.shadowTint : undefined,
                  shadowOpacity: attachmentGrammar === 'fluid' ? 0.12 : attachmentGrammar === 'organic' ? 0.05 : 0,
                  shadowRadius: attachmentGrammar === 'fluid' ? 8 : 5,
                  shadowOffset: { width: 0, height: 3 },
                  elevation: attachmentGrammar === 'fluid' ? 1 : 0,
                  ...(attachmentGrammar === 'fluid' ? glassShadowStyle(colors, 'control') : {}),
                  overflow: 'hidden',
                }}
              >
                {attachmentGrammar === 'organic' ? <View accessible={false} pointerEvents="none" style={{ position: 'absolute', width: 30, height: 18, borderRadius: 15, right: -5, top: -5, backgroundColor: colors.ui.icon.accentBackground, opacity: 0.26 }} /> : null}
                {attachmentGrammar === 'material' ? <View accessible={false} pointerEvents="none" style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.ui.icon.accentBackground, opacity: 0.1 }} /> : null}
                <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 11, fontWeight: '700', maxWidth: attachmentLabelMaxWidth }}>
                  {missing ? t('chat.savedDocuments.missingAttachment', { name: item.name }) : item.name}
                </Text>
                {unavailable ? <Text style={{ color: colors.ui.tone.warning.foreground, fontSize: 11, maxWidth: attachmentLabelMaxWidth }}>
                  {t('chat.attachmentUnavailable')}
                </Text> : null}
                {identity ? <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: colors.textSecondary, fontSize: 11, maxWidth: attachmentLabelMaxWidth }}>
                  {identity}
                </Text> : null}
              </View>
            </IslePressable>
          })}
        </View>
      ) : null}
      {hasTemporaryDraftAttachments(attachments) ? <Text testID="composer-temporary-attachments"
        accessibilityLiveRegion={hasUnavailableFiles ? 'polite' : undefined}
        style={{ color: hasUnavailableFiles ? colors.ui.tone.warning.foreground : colors.textSecondary, fontSize: 11, lineHeight: 16, paddingHorizontal: 12, paddingTop: 6 }}>
        {t(hasUnavailableFiles ? 'chat.composerReselectAttachments' : 'chat.composerTemporaryAttachments')}
      </Text> : null}
      {pickingAttachment ? <View
        style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 6 }}>
        <View accessible accessibilityRole="progressbar" accessibilityLabel={t('chat.attachmentPickerPending')}
          accessibilityState={{ busy: true }} accessibilityLiveRegion="polite"
          style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexGrow: 1, flexBasis: 140 }}>
          <HighFrameSpinner color={colors.textSecondary} size={14} />
          <Text style={{ color: colors.textSecondary, fontSize: 11, lineHeight: 16, flexShrink: 1 }}>{t('chat.attachmentPickerPending')}</Text>
        </View>
        <IsleButton compact label={t('chat.cancelAttachmentSelection')} onPress={() => {
          if (!ownsAttachmentPicker?.() || attachmentPickerOwnerRef.current !== ownsAttachmentPicker) return
          attachmentPickerOwnerRef.current = null
          attachmentSelectionRef.current?.controller.abort()
          setAttachmentPickerOwner(undefined)
        }} />
      </View> : null}
      {(attachmentsOpen || utilitiesOpen) ? (
        <View
          style={{ gap: 10, paddingHorizontal: toolsLayout.panelHorizontalPadding, paddingTop: 10 }}
        >
          <UtilityGroupTitle label={t('chat.inputTools')} />
          <View style={{ flexDirection: 'row', gap: toolsLayout.chipGap, flexWrap: 'wrap' }}>
            <AttachmentChip label={t('chat.savedDocuments.title')} accessibilityHint={draftRestoreHint ?? t('chat.savedDocuments.hint')}
              disabled={!canPickSavedDocument}
              minWidth={toolsLayout.chipMinWidth} maxWidth={toolsLayout.chipMaxWidth}
              onPress={openSavedDocuments}>
              <AppIcon name="prompt" color={colors.textSecondary} size={15} strokeWidth={appIconStroke.fine} />
            </AttachmentChip>
            <AttachmentChip label={t('chat.attachImage')} accessibilityHint={multimodalAccessibilityHint('image', 'chat.attachImageAccessibilityHint')} disabled={pickingAttachment || !isMultimodalEntryAvailable('image')} minWidth={toolsLayout.chipMinWidth} maxWidth={toolsLayout.chipMaxWidth} onPress={() => addAttachment('image', pickImage)}>
              <AppIcon name="image" color={!pickingAttachment && isMultimodalEntryAvailable('image') ? colors.textSecondary : colors.ui.control.disabledForeground} size={15} strokeWidth={appIconStroke.fine} />
            </AttachmentChip>
            <AttachmentChip label={t('chat.attachCamera')} accessibilityHint={multimodalAccessibilityHint('camera', 'chat.attachCameraAccessibilityHint')} disabled={pickingAttachment || !isMultimodalEntryAvailable('camera')} minWidth={toolsLayout.chipMinWidth} maxWidth={toolsLayout.chipMaxWidth} onPress={() => addAttachment('camera', takePhoto)}>
              <AppIcon name="camera" color={!pickingAttachment && isMultimodalEntryAvailable('camera') ? colors.textSecondary : colors.ui.control.disabledForeground} size={15} strokeWidth={appIconStroke.fine} />
            </AttachmentChip>
            <AttachmentChip label={t('chat.attachFile')} accessibilityHint={multimodalAccessibilityHint('file', 'chat.attachFileAccessibilityHint')} disabled={pickingAttachment || !isMultimodalEntryAvailable('file')} minWidth={toolsLayout.chipMinWidth} maxWidth={toolsLayout.chipMaxWidth} onPress={() => addAttachment('file', pickDocument)}>
              <AppIcon name="attachment" color={!pickingAttachment && isMultimodalEntryAvailable('file') ? colors.textSecondary : colors.ui.control.disabledForeground} size={15} strokeWidth={appIconStroke.fine} />
            </AttachmentChip>
            <AttachmentChip
              label={recording ? t('chat.stopRecording') : t('chat.voiceInput')}
              accessibilityHint={recording ? t('chat.stopRecordingAccessibilityHint') : multimodalAccessibilityHint('voice', 'chat.voiceInputAccessibilityHint')}
              active={recording}
              disabled={voiceControlDisabled}
              minWidth={toolsLayout.chipMinWidth}
              maxWidth={toolsLayout.chipMaxWidth}
              onPress={handleVoicePress}
            >
              <AppIcon name="microphone" color={recording ? colors.ui.tone.danger.foreground : isMultimodalEntryAvailable('voice') ? colors.textSecondary : colors.ui.control.disabledForeground} size={15} strokeWidth={appIconStroke.fine} />
            </AttachmentChip>
            {hasCommands ? (
              <AttachmentChip label={t('chat.openCommandPanel')} accessibilityHint={t('chat.openCommandPanelAccessibilityHint')} disabled={!!documentAdmission} minWidth={toolsLayout.chipMinWidth} maxWidth={toolsLayout.chipMaxWidth} onPress={openCommandEntry}>
                <AppIcon name="slash-command" color={colors.textSecondary} size={15} strokeWidth={appIconStroke.fine} />
              </AttachmentChip>
            ) : null}
            <AttachmentChip label={t('chat.codeWorkspace')} disabled={!!documentAdmission} minWidth={toolsLayout.chipMinWidth} maxWidth={toolsLayout.chipMaxWidth}
              onPress={() => { closeUtilities(); Keyboard.dismiss(); setWorkspaceOpen(true) }}>
              <AppIcon name="code" color={colors.textSecondary} size={15} strokeWidth={appIconStroke.fine} />
            </AttachmentChip>
            {onOpenKnowledge ? (
              <AttachmentChip label={t('chat.importKnowledge')} accessibilityHint={t('chat.importKnowledgeAccessibilityHint')} minWidth={toolsLayout.chipMinWidth} maxWidth={toolsLayout.chipMaxWidth} onPress={openKnowledge}>
                <AppIcon name="knowledge" color={colors.textSecondary} size={15} strokeWidth={appIconStroke.fine} />
              </AttachmentChip>
            ) : null}
          </View>
        </View>
      ) : null}
      {workspaceOpen ? <CodeWorkspaceSheet onClose={() => { setWorkspaceOpen(false); editor.refocus() }} onInsertPath={insertWorkspacePath} /> : null}
      {canPickSavedDocument && ownsSavedDocumentPicker?.() ? <SavedDocumentPicker onClose={() => closeSavedDocuments()}
        selectedIds={attachments.flatMap(item => item.savedDocumentId ? [item.savedDocumentId] : [])}
        onSelect={selectSavedDocument} /> : null}
      {!draftResetPending && (webDraftConflict || draftRestoreFailed || ((webDraftSaveFailed || documentSaveFailed) && !sending)) ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 6 }}>
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ color: colors.ui.tone.danger.foreground, fontSize: 12, lineHeight: 18, flexShrink: 1 }}>
          {webDraftConflict
            ? t(content.trim() ? 'chat.draftSaveConflict' : attachments.length ? 'chat.draftAttachmentSaveConflict' : 'chat.draftSaveConflict')
            : t(draftRestoreFailed ? 'chat.draftRestoreFailed' : 'chat.draftSaveFailed')}
        </Text>
        {webDraftConflict
          ? content.trim() ? <IsleButton compact label={t('chat.composerCopyAll')} disabled={Platform.OS === 'web' && clipboardWritePending} onPress={() => void copyEntireDraft()} /> : null
          : <IsleButton compact label={t(draftRestoreFailed ? 'common.retry' : 'chat.retryDraftSave')}
              onPress={draftRestoreFailed ? retryDraftRestore : event => {
                const trigger = focusedWebPressTarget(event)
                retryDraftSave(trigger && (() => {
                  if (trigger.isConnected && trigger.ownerDocument.activeElement === trigger) editor.inputRef.current?.focus()
                }))
              }} />}
      </View> : null}
      {hasSendableDraft && (deferredDraftWaiting || (restoreInitialDraftIfEmpty && initialDraftKey !== consumedDraftKey && (initialDraft?.trim() || initialAttachments?.length)))
        ? <Text testID="composer-waiting-draft" accessibilityLiveRegion="polite"
          style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 18, marginHorizontal: 12, marginTop: 8 }}>
          {t('chat.composerWaitingDraft')}
        </Text> : null}
      {pendingNotice ? (
        <IslePressable
          haptic
          onPress={onClearPending}
          accessibilityRole="button"
          accessibilityLabel={t('chat.clearPending')}
          accessibilityHint={t('chat.clearPendingAccessibilityHint')}
          accessibilityValue={{ text: pendingNotice }}
          accessibilityLiveRegion="polite"
          style={{
            marginHorizontal: 10,
            marginTop: 10,
            minHeight: ISLE_MIN_TOUCH_TARGET,
            borderRadius: compactControlRadius,
            paddingHorizontal: 11,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: colors.ui.tone.warning.background,
            borderWidth: subtleBorderWidth,
            borderColor: colors.ui.tone.warning.border,
          }}
        >
            <Text accessible={false} importantForAccessibility="no" style={{ color: colors.ui.tone.warning.foreground, fontSize: 12, lineHeight: 18, paddingVertical: 8, fontWeight: '700' }}>
            {pendingNotice}
              {'\n'}{t('chat.streamingPendingHint')}
          </Text>
        </IslePressable>
      ) : null}
      <ComposerVoiceStatus
        state={voiceInput.state}
        canRetryTranscription={voiceInput.canRetryTranscription}
        onStop={() => void voiceInput.stop()}
        onCancel={() => void voiceInput.cancel()}
        onRetry={voiceStartLocked ? undefined : handleVoiceRetry}
        onOpenSettings={() => void voiceInput.openSettings()}
      />
      {showCommandPanel ? (
        <View
          style={{ paddingHorizontal: 10, paddingTop: 10 }}
        >
          <View style={{ borderRadius: fieldRadius, padding: 8, backgroundColor: raisedSurface, borderWidth: subtleBorderWidth, borderColor: raisedBorder, gap: 6 }}>
            {commandMatches.map((command) => (
              <ComposerPickRow
                key={command.id}
                title={command.label}
                description={command.description}
                icon={<AppIcon name="slash-command" color={colors.ui.icon.accentForeground} size={14} strokeWidth={appIconStroke.strong} />}
                accessibilityHint={t('chat.selectCommandAccessibilityHint', { command: command.label })}
                onPress={() => applyCommand(command)}
              />
            ))}
            {referenceMatches.map((reference) => (
              <ComposerPickRow
                key={`${reference.type}-${reference.id}`}
                title={reference.label}
                description={referenceDescription(reference, t)}
                icon={<AppIcon name="mention" color={colors.ui.icon.accentForeground} size={14} strokeWidth={appIconStroke.strong} />}
                accessibilityHint={t('chat.selectReferenceAccessibilityHint', { reference: reference.label })}
                onPress={() => applyReference(reference)}
              />
            ))}
            {!commandMatches.length && !referenceMatches.length ? (
              <Text style={{ color: colors.textTertiary, fontSize: 11, fontWeight: '800', paddingHorizontal: 8, paddingVertical: 6 }}>
                {trigger?.type === 'command' ? t('chat.noCommandMatches') : t('chat.noReferenceMatches')}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
      <View testID="composer-input-dock" style={{
        minHeight: COMPOSER_INPUT_MIN_HEIGHT + 6,
        flexDirection: stackControlRow ? 'column' : 'row',
        flexWrap: wrapWebControls ? 'wrap' : 'nowrap',
        alignItems: stackControlRow ? 'stretch' : 'center',
        paddingHorizontal: 0,
        paddingTop: 0,
        paddingBottom: bottomAccessory ? 4 : 2,
        columnGap: activityState === 'idle' ? 8 : 6,
        rowGap: COMPOSER_CONTROL_ROW_GAP,
      }}>
        {!stackControlRow && leadingAccessory ? <View key="leading-accessory" style={{ flexShrink: 0, minWidth: 0, alignSelf: 'center' }}>{leadingAccessory}</View> : null}
        {/* Keep this input parent mounted through width/focus changes; only its flex geometry changes. */}
        <View key="message-input" style={{
          flex: composerGeometry.controlsStacked ? undefined : 1,
          width: composerGeometry.controlsStacked ? '100%' : undefined,
          minWidth: 0,
          justifyContent: 'center',
          ...(wrapWebControls && { order: -1 }),
        }}>
          <MessageInput
            value={content}
            onChangeText={(value, selection) => {
              if (!isDraftEditingLocked()) editor.changeText(value, selection, rebasePendingAppend(value))
            }}
            surfaceHeight={composerGeometry.messageInputHeight}
            bodyHeight={composerGeometry.bodyViewportHeight}
            paddingVertical={COMPOSER_INPUT_VERTICAL_PADDING}
            toolbarBottomPadding={composerGeometry.toolbarBottomPadding}
            sizeMode={compactEditing ? 'compact' : editor.sizeMode}
            motion={motion}
            focused={focused}
            colors={colors}
            placeholder={streaming ? t('chat.keepTyping') : placeholder ?? ''}
            accessibilityLabel={t('chat.inputAccessibility')}
            accessibilityHint={draftResetHint ?? (restoringDeferredDraft ? t('chat.draftRestoring') : documentAdmission ? t('chat.sendingAccessibilityHint') : streaming ? t('chat.keepTypingInputAccessibilityHint') : t('chat.inputAccessibilityHint'))}
            accessibilityState={{ disabled: disabled || draftResetPending || restoringDeferredDraft }}
            accessibilityValue={draftAccessibilityValue}
            editable={!disabled && !draftResetPending && !draftEditingLocked}
            multiline={multilineInput}
            scrollEnabled={composerGeometry.bodyScrollEnabled}
            submitBehavior={multilineInput ? 'newline' : 'submit'}
            selection={editor.selection}
            inputRef={editor.inputRef}
            onSelectionChange={editor.changeSelection}
            onSubmitEditing={() => {
              if (multilineInput) return
              void submit()
            }}
            onContentHeightChange={editor.measureContentHeight}
            onFocus={() => {
              setFocused(true)
              onFocus?.()
            }}
            onBlur={() => {
              editor.notifyBlur()
              setFocused(false)
              onBlur?.()
            }}
            reviewExpandVisible={composerGeometry.reviewExpandVisible}
            tools={{
              labels: {
                characterCount: t('chat.composerCharacterCount', {
                  count: draftCharacterCount,
                }),
                undo: t('chat.composerUndo'),
                undoHint: t('chat.composerUndoHint'),
                redo: t('chat.composerRedo'),
                redoHint: t('chat.composerRedoHint'),
                unorderedList: t('chat.composerUnorderedList'),
                unorderedListHint: t('chat.composerUnorderedListHint'),
                orderedList: t('chat.composerOrderedList'),
                orderedListHint: t('chat.composerOrderedListHint'),
                quote: t('chat.composerQuote'),
                quoteHint: t('chat.composerQuoteHint'),
                codeBlock: t('chat.composerCodeBlock'),
                codeBlockHint: t('chat.composerCodeBlockHint'),
                collapse: t('chat.composerCollapseDraft'),
                collapseHint: t('chat.composerCollapseDraftHint'),
                expand: t('chat.composerExpandDraft'),
                expandHint: t('chat.composerExpandDraftHint'),
                more: t('chat.composerMoreTools'),
                moreHint: t('chat.composerMoreToolsHint'),
                back: t('chat.composerBackToFormatting'),
                backHint: t('chat.composerBackToFormattingHint'),
                copyAll: t('chat.composerCopyAll'),
                copyAllHint: t('chat.composerCopyAllHint'),
                clearText: t('chat.composerClearText'),
                clearTextHint: t('chat.composerClearTextHint'),
              },
              editLocked: draftEditingLocked,
              canUndo: editor.canUndo,
              canRedo: editor.canRedo,
              onUndo: () => { if (!isDraftEditingLocked()) editor.undo() },
              onRedo: () => { if (!isDraftEditingLocked()) editor.redo() },
              onMarkdown: action => { if (!isDraftEditingLocked()) editor.applyMarkdown(action) },
              onCopyAll: () => void copyEntireDraft(),
              onClearText: () => void confirmClearDraftText(),
              onExpand: editor.expandLarge,
              onCollapse: editor.collapseLarge,
            }}
            inputProps={COMPOSER_INPUT_WEB_SCROLLBAR_PROPS}
          />
        </View>
        {/* An explicit row contributes its full height to Yoga measurement;
            wrapping percentage-width input siblings can undermeasure the dock. */}
        <View testID="composer-control-row" style={{
          flexDirection: 'row',
          alignItems: 'center',
          flexShrink: 0,
          width: stackControlRow ? '100%' : undefined,
          gap: activityState === 'idle' ? 8 : 6,
          ...(!composerGeometry.controlsStacked && middleAccessory ? { width: '40%', maxWidth: 280 } as const : {}),
          ...(wrapWebControls && { flexGrow: 1, flexBasis: 0, minWidth: 0 }),
        }}>
          {stackControlRow && leadingAccessory ? <View key="leading-accessory" style={{ flexShrink: 0, minWidth: 0, alignSelf: 'center' }}>{leadingAccessory}</View> : null}
          {showInlineUtilities ? (
            <IslePressable
              ref={inlineUtilitiesTriggerRef}
              haptic
              onPress={() => setAttachmentsOpen((value) => !value)}
              accessibilityRole="button"
              accessibilityLabel={attachmentsOpen ? t('chat.collapseAttachments') : t('chat.expandAttachments')}
              accessibilityHint={attachmentsOpen ? t('chat.collapseAttachmentsAccessibilityHint') : t('chat.expandAttachmentsAccessibilityHint')}
              accessibilityState={{ expanded: attachmentsOpen }}
              hitSlop={COMPOSER_CONTROL_HIT_SLOP}
              style={{
                width: utilityControlWidth,
                height: COMPOSER_DOCK_CONTROL_SIZE,
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: compactControlRadius,
                backgroundColor: attachmentsOpen ? colors.ui.actionBar.itemActiveBackground : 'transparent',
                borderWidth: attachmentsOpen ? subtleBorderWidth : 0,
                borderColor: attachmentsOpen ? colors.ui.control.primaryBorder : raisedBorder,
              }}
            >
              {attachmentsOpen ? <AppIcon name="collapse" color={colors.ui.control.primaryForeground} size={16} /> : <AppIcon name="add" color={colors.textSecondary} size={16} />}
            </IslePressable>
          ) : null}
          {showInlineCommand ? (
            <IslePressable
              haptic
              disabled={!!documentAdmission}
              onPress={openCommandEntry}
              accessibilityRole="button"
              accessibilityLabel={t('chat.openCommandPanel')}
              accessibilityHint={t('chat.openCommandPanelAccessibilityHint')}
              accessibilityState={{ disabled: !!documentAdmission }}
              hitSlop={COMPOSER_CONTROL_HIT_SLOP}
              style={{
                width: utilityControlWidth,
                height: COMPOSER_DOCK_CONTROL_SIZE,
                borderRadius: compactControlRadius,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: 'transparent',
                borderWidth: 0,
                borderColor: raisedBorder,
              }}
            >
              <AppIcon name="slash-command" color={colors.textSecondary} size={16} strokeWidth={appIconStroke.strong} />
            </IslePressable>
          ) : null}
          {middleAccessory ? <View testID="composer-middle-accessory" style={{ flex: 1, minWidth: 0 }}>{middleAccessory}</View>
            : composerGeometry.controlsStacked || showInlineUtilities || showInlineCommand ? <View style={{ flex: 1, minWidth: 0 }} /> : null}
          {showInlineVoice ? <IslePressable
            haptic
            onPress={handleVoicePress}
            disabled={voiceControlDisabled}
            accessibilityRole="button"
            accessibilityLabel={recording ? t('chat.stopRecording') : t('chat.voiceInput')}
            accessibilityHint={recording ? t('chat.stopRecordingAccessibilityHint') : multimodalAccessibilityHint('voice', 'chat.voiceInputAccessibilityHint')}
            accessibilityState={{ selected: recording, busy: voiceBusy, disabled: voiceControlDisabled }}
            hitSlop={COMPOSER_CONTROL_HIT_SLOP}
            style={{
              width: utilityControlWidth,
              height: COMPOSER_DOCK_CONTROL_SIZE,
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: compactControlRadius,
              backgroundColor: recording ? colors.ui.tone.danger.background : 'transparent',
              borderWidth: recording ? subtleBorderWidth : 0,
              borderColor: recording ? colors.ui.tone.danger.border : 'transparent',
              opacity: voiceControlDisabled ? 0.5 : 1,
            }}
            >
              <AppIcon name="microphone" color={recording ? colors.ui.tone.danger.foreground : isMultimodalEntryAvailable('voice') ? colors.textSecondary : colors.ui.control.disabledForeground} size={16} />
            </IslePressable> : null}
          {trailingAccessory ? <View style={{ flexShrink: 0 }}>{trailingAccessory}</View> : null}
          <SendButton
            visible={showSendAction}
            disabled={disabled}
            canSend={canSend}
            sending={sendBusy}
            streaming={streaming}
            hasSendableDraft={hasRestoredSendableDraft}
            activityState={activityState}
            motion={motion}
            onSend={() => void submit()}
            onStop={onStop}
            colors={colors}
            accessibilityLabel={showStopAction ? t('chat.stopGenerating') : t('chat.sendMessage')}
            accessibilityHint={sendButtonAccessibilityHint()}
          />
        </View>
      </View>
      {floatingAccessory ? (
        <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, minHeight: ISLE_MIN_TOUCH_TARGET, zIndex: 2 }}>
          {floatingAccessory}
        </View>
      ) : null}
      {bottomAccessory ? (
        <View style={{ paddingHorizontal: 7, paddingTop: 0, paddingBottom: 7 }}>
          {bottomAccessory}
        </View>
      ) : null}
      {draftStatusVisible ? (
        <View
          testID="composer-draft-status"
          accessibilityLiveRegion={draftWarningLabel ? 'polite' : undefined}
          style={{ minHeight: 18, paddingHorizontal: 12, paddingBottom: 8, marginTop: 2, gap: 3 }}
        >
          <Text style={{ color: colors.textTertiary, fontSize: 11, lineHeight: 16, fontWeight: '600' }}>
            {draftStatusLabel}
          </Text>
          {draftWarningLabel ? (
            <Text testID="composer-draft-warning" style={{ color: colors.ui.tone.warning.foreground, fontSize: 12, lineHeight: 18, fontWeight: '500' }}>
              {draftWarningLabel}
            </Text>
          ) : null}
        </View>
      ) : null}
      </View>
    </ChatComposerThemeSurface>
  )
}

function ComposerVoiceStatus({
  state,
  canRetryTranscription = false,
  onStop,
  onCancel,
  onRetry,
  onOpenSettings,
}: {
  state: ComposerVoiceState
  canRetryTranscription?: boolean
  onStop: () => void
  onCancel: () => void
  onRetry?: () => void
  onOpenSettings: () => void
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  if (state.phase === 'idle') return null

  const durationLabel = 'durationMillis' in state ? formatComposerVoiceDuration(state.durationMillis) : null
  const isError = state.phase === 'error'
  const isSuccess = state.phase === 'success'
  const isRecording = state.phase === 'recording'
  const needsSettings = isError && state.kind === 'permission' && !state.canAskAgain
  const settingsOpening = needsSettings && state.settingsStatus === 'opening'
  const settingsOpenFailed = needsSettings && state.settingsStatus === 'failed'
  const canRetry = isError && !needsSettings && state.kind !== 'unavailable' && state.kind !== 'web-insecure' && state.kind !== 'web-unsupported'
  const canCancel = state.phase === 'permission-request' || state.phase === 'recording' || state.phase === 'stopping' || state.phase === 'transcribing'

  let title = t('chat.voiceInput')
  let message = t('chat.voiceInputAccessibilityHint')
  if (state.phase === 'permission-request') {
    title = t('chat.voicePermissionRequesting')
    message = t('chat.voicePermissionRequestingMessage')
  } else if (state.phase === 'recording') {
    title = t('chat.voiceRecording')
    message = t('chat.voiceRecordingMessage')
  } else if (state.phase === 'stopping') {
    title = t('chat.voiceStopping')
    message = t('chat.voiceStoppingMessage')
  } else if (state.phase === 'cancelling') {
    title = t('chat.voiceCancelling')
    message = t('chat.voiceCancellingMessage')
  } else if (state.phase === 'transcribing') {
    title = t('chat.transcribing')
    message = t('chat.transcribingMessage')
  } else if (state.phase === 'success') {
    title = t('chat.voiceAddedToDraft')
    message = t('chat.voiceAddedToDraftMessage')
  } else if (state.kind === 'permission') {
    title = t('chat.microphonePermissionMissing')
    message = settingsOpenFailed ? t('chat.microphonePermissionSettingsOpenFailed')
      : state.canAskAgain ? t('chat.microphonePermissionRetryMessage') : t('chat.microphonePermissionSettingsMessage')
  } else if (state.kind === 'web-insecure') {
    title = t('chat.voiceUnavailable')
    message = t('chat.voiceWebInsecureMessage')
  } else if (state.kind === 'web-unsupported') {
    title = t('chat.voiceUnavailable')
    message = t('chat.voiceWebUnsupportedMessage')
  } else if (state.kind === 'unavailable') {
    title = t('chat.voiceUnavailable')
    message = t('chat.voiceUnavailableMessage')
  } else {
    title = t('chat.voiceFailed')
    message = canRetryTranscription ? t('chat.voiceTranscriptionRetryMessage')
      : state.kind === 'transcription' ? t('chat.voiceTranscriptionFailedMessage') : t('chat.voiceFailedMessage')
  }

  return (
    <View
      style={{
        marginHorizontal: 10,
        marginTop: 10,
        padding: 8,
        borderRadius: colors.ui.radius.field,
        backgroundColor: isError
          ? colors.ui.tone.warning.background
          : isSuccess
            ? colors.ui.tone.success.background
            : colors.ui.semantic.surface.muted,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isError
          ? colors.ui.tone.warning.border
          : isSuccess
            ? colors.ui.tone.success.border
            : colors.ui.semantic.chrome.border,
        gap: 8,
      }}
    >
      <View style={{ minHeight: 28, flexDirection: 'row', alignItems: 'center', gap: 9 }}>
        <View
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          style={{ width: 24, height: 24, alignItems: 'center', justifyContent: 'center' }}
        >
          {isRecording ? (
            <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: colors.ui.tone.danger.foreground }} />
          ) : state.phase === 'permission-request' || state.phase === 'stopping' || state.phase === 'cancelling' || state.phase === 'transcribing' ? (
            <HighFrameSpinner color={colors.textSecondary} size={16} />
          ) : (
            <AppIcon name={isSuccess ? 'check' : 'microphone'} color={isError ? colors.ui.tone.warning.foreground : colors.textSecondary} size={16} />
          )}
        </View>
        <View
          accessible
          accessibilityRole="text"
          accessibilityLiveRegion="polite"
          accessibilityLabel={`${title}. ${message}`}
          accessibilityValue={durationLabel ? { text: durationLabel } : undefined}
          style={{ flex: 1, minWidth: 0 }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.text, fontSize: 12, lineHeight: 16, fontWeight: '800' }}>
              {title}
            </Text>
            {durationLabel ? (
              <Text accessible={false} importantForAccessibility="no" style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 16, fontVariant: ['tabular-nums'], fontWeight: '800' }}>
                {durationLabel}
              </Text>
            ) : null}
          </View>
          <Text numberOfLines={settingsOpenFailed || canRetryTranscription ? undefined : 2} style={{ color: colors.textTertiary, fontSize: 10.5, lineHeight: 14, fontWeight: '600' }}>
            {message}
          </Text>
        </View>
      </View>

      {isRecording || canCancel || canRetry || needsSettings || isError ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6 }}>
          {isRecording ? (
            <ComposerVoiceAction label={t('chat.stopRecording')} hint={t('chat.stopRecordingAccessibilityHint')} icon="stop" emphasized onPress={onStop} />
          ) : null}
          {canRetry && onRetry ? (
            <ComposerVoiceAction label={t(canRetryTranscription ? 'chat.retryVoiceTranscription' : 'chat.retryVoiceInput')}
              hint={t(canRetryTranscription ? 'chat.retryVoiceTranscriptionAccessibilityHint' : 'chat.retryVoiceInputAccessibilityHint')}
              icon="retry" emphasized onPress={onRetry} />
          ) : null}
          {needsSettings ? (
            <ComposerVoiceAction label={t('chat.openMicrophoneSettings')} hint={t('chat.openMicrophoneSettingsAccessibilityHint')}
              icon="settings" emphasized busy={settingsOpening} onPress={onOpenSettings} />
          ) : null}
          {canCancel || isError ? (
            <ComposerVoiceAction
              label={t(canRetryTranscription ? 'chat.discardVoiceRecording' : isError ? 'chat.dismissVoiceError' : 'chat.cancelVoiceInput')}
              hint={t(canRetryTranscription ? 'chat.discardVoiceRecordingAccessibilityHint' : isError ? 'chat.dismissVoiceErrorAccessibilityHint' : 'chat.cancelVoiceInputAccessibilityHint')}
              icon="close"
              onPress={onCancel}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  )
}

function ComposerVoiceAction({
  label,
  hint,
  icon,
  emphasized = false,
  busy = false,
  onPress,
}: {
  label: string
  hint: string
  icon: AppIconName
  emphasized?: boolean
  busy?: boolean
  onPress: () => void
}) {
  const { colors } = useAppTheme()
  return (
    <IslePressable
      haptic
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={busy ? { busy, disabled: true } : undefined}
      disabled={busy}
      hitSlop={COMPOSER_CONTROL_HIT_SLOP}
      style={{
        minWidth: 44,
        minHeight: 44,
        paddingHorizontal: 11,
        borderRadius: colors.ui.radius.controlLarge,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: emphasized ? colors.ui.control.primaryBackground : colors.ui.semantic.surface.base,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: emphasized ? colors.ui.control.primaryBorder : colors.ui.semantic.chrome.border,
      }}
    >
      <AppIcon name={icon} color={emphasized ? colors.ui.control.primaryForeground : colors.textSecondary} size={15} strokeWidth={appIconStroke.strong} />
      <Text numberOfLines={1} style={{ color: emphasized ? colors.ui.control.primaryForeground : colors.textSecondary, fontSize: 11, fontWeight: '800' }}>
        {label}
      </Text>
    </IslePressable>
  )
}

function ComposerPickRow({
  title,
  description,
  icon,
  accessibilityHint,
  onPress,
}: {
  title: string
  description?: string
  icon: ReactNode
  accessibilityHint?: string
  onPress: () => void
}) {
  const { colors, isLiquidGlass } = useAppTheme()
  const rowRadius = colors.ui.radius.field
  const rowBackground = isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted
  const rowBorderColor = isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border
  const iconBackground = isLiquidGlass ? colors.ui.actionBar.itemActiveBackground : colors.ui.icon.accentBackground
  return (
    <IslePressable
      haptic
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={accessibilityHint}
      accessibilityValue={description ? { text: description } : undefined}
      hitSlop={COMPOSER_CONTROL_HIT_SLOP}
      style={{ minHeight: 44, borderRadius: rowRadius, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 9, backgroundColor: rowBackground, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: rowBorderColor }}
    >
      <View style={{ width: 24, height: 24, borderRadius: colors.ui.radius.controlSmall, alignItems: 'center', justifyContent: 'center', backgroundColor: iconBackground }}>
        {icon}
      </View>
      <View style={{ flex: 1 }}>
        <Text numberOfLines={1} style={{ color: colors.text, fontSize: 12, fontWeight: '800' }}>
          {title}
        </Text>
        {description ? (
          <Text numberOfLines={1} style={{ color: colors.textTertiary, fontSize: 10, fontWeight: '800', marginTop: 1 }}>
            {description}
          </Text>
        ) : null}
      </View>
    </IslePressable>
  )
}

function filterCommands(commands: ComposerCommand[], query: string): ComposerCommand[] {
  const needle = normalizeSearchText(query)
  if (!needle) return commands
  return commands.filter((command) => normalizeSearchText(`${command.label} ${command.description ?? ''}`).includes(needle))
}

function filterReferences(references: CommandReference[], query: string): CommandReference[] {
  const needle = normalizeSearchText(query)
  if (!needle) return references
  return references.filter((reference) => normalizeSearchText(`${reference.label} ${reference.value} ${reference.type}`).includes(needle))
}

function getActiveTrigger(value: string): { type: 'command' | 'reference'; query: string; start: number } | null {
  const match = value.match(/(^|\s)([/@])([^\s/@]*)$/)
  if (!match || match.index === undefined) return null
  const token = match[0]
  const prefixLength = /^\s/.test(token) ? 1 : 0
  return {
    type: match[2] === '/' ? 'command' : 'reference',
    query: match[3] ?? '',
    start: match.index + prefixLength,
  }
}

function referenceDescription(reference: CommandReference, t: (key: string) => string): string {
  switch (reference.type) {
    case 'skill':
      return 'Skill'
    case 'provider':
      return t('settings.providerManagement')
    case 'model':
      return String(reference.metadata?.providerName ?? t('chat.model'))
    case 'knowledge':
      return t('settings.knowledge')
    case 'memory':
      return t('settings.memory')
  }
}

interface IconButtonProps {
  label: string
  accessibilityHint?: string
  active?: boolean
  disabled?: boolean
  minWidth?: number
  maxWidth?: number
  children: ReactNode
  onPress: () => void
}

function AttachmentChip({ label, accessibilityHint, active = false, disabled = false, minWidth, maxWidth, children, onPress }: IconButtonProps) {
  const { colors, isLiquidGlass, canonicalThemeId } = useAppTheme()
  const expression = resolveThemeComponentExpression(canonicalThemeId, 'attachment')
  const grammar = expression.motion
  const idleBackground = isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.base
  const idleBorder = isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border
  return (
    <IslePressable
      haptic
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={active ? { selected: true, busy: true } : undefined}
      testID={`composer-attachment-action-${canonicalThemeId}`}
      hitSlop={COMPOSER_CONTROL_HIT_SLOP}
      style={{
        minHeight: 44,
        minWidth,
        maxWidth,
        paddingHorizontal: grammar === 'precision' ? 8 : grammar === 'organic' ? 14 : 12,
        borderRadius: grammar === 'precision' ? 2 : grammar === 'organic' ? 14 : grammar === 'material' ? 10 : colors.ui.radius.controlLarge,
        flexDirection: 'row',
        alignItems: 'center',
        gap: grammar === 'organic' ? 8 : 6,
        backgroundColor: disabled ? 'transparent' : active ? colors.ui.tone.danger.background : grammar === 'precision' ? 'transparent' : idleBackground,
        borderWidth: disabled ? 1 : expression.border === 'none' ? 0 : grammar === 'precision' ? 0 : 1,
        borderBottomWidth: !disabled && grammar === 'precision' ? StyleSheet.hairlineWidth : undefined,
        borderColor: disabled ? colors.ui.control.disabledBorder : active ? colors.ui.tone.danger.border : idleBorder,
        shadowColor: grammar === 'fluid' || grammar === 'organic' ? colors.shadowTint : undefined,
        shadowOpacity: grammar === 'fluid' ? 0.12 : grammar === 'organic' ? 0.05 : 0,
        shadowRadius: grammar === 'fluid' ? 8 : 5,
        shadowOffset: { width: 0, height: 3 },
        elevation: grammar === 'fluid' ? 2 : 0,
        ...(grammar === 'fluid' ? glassShadowStyle(colors, 'control') : {}),
        overflow: 'hidden',
      }}
    >
      {grammar === 'organic' ? <View accessible={false} pointerEvents="none" style={{ position: 'absolute', width: 34, height: 20, borderRadius: 17, right: -6, top: -5, backgroundColor: colors.ui.icon.accentBackground, opacity: active ? 0.36 : 0.2 }} /> : null}
      {grammar === 'material' ? <View accessible={false} pointerEvents="none" style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.ui.icon.accentBackground, opacity: active ? 0.2 : 0.08 }} /> : null}
      {children}
      <Text numberOfLines={1} style={{ color: disabled ? colors.ui.control.disabledForeground : active ? colors.ui.tone.danger.foreground : colors.textSecondary, fontSize: 11, fontWeight: '800', flexShrink: 1 }}>{label}</Text>
    </IslePressable>
  )
}

function UtilityGroupTitle({ label }: { label: string }) {
  const { colors } = useAppTheme()
  return (
    <Text style={{ color: colors.textTertiary, fontSize: 10, fontWeight: '700', textTransform: 'uppercase' }}>
      {label}
    </Text>
  )
}

import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Platform, StyleSheet, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native'
import { Text, TextInput } from '@/components/ui/AppText'
import type { TFunction } from 'i18next'
import { router } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { MotiView } from 'moti'
import { useNavigationTrigger } from '@/components/navigation/AnimatedNavigationTrigger'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { CONVERSATION_HISTORY_PIN_LIMIT } from '@/modules/conversations'
import { useChatStore } from '@/store/chatStore'
import { IslePressable } from '@/components/ui/isle'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { motionTokens } from '@/theme/animation'
import { useIsleDialog } from '@/components/ui/isle'
import type { CanonicalThemeId } from '@/types/settingsContracts'
import { HistoryRowContent, HistoryRowFrame, type HistoryVisualTokens } from '@/components/main/history/HistoryPresentation'
import type { ConversationRowData } from './conversationRowData'
import { useConversationRowPress } from './useConversationRowPress'
import { useConversationRenameDraft } from './ConversationRenameDrafts'

const ROW_ACTION_HIT_SLOP = { top: 10, right: 10, bottom: 10, left: 10 }
const ROW_CONTAINER_BOTTOM_SPACING = 0
const ROW_MINUTE_MS = 60 * 1000
const ROW_HOUR_MS = 60 * ROW_MINUTE_MS
const ROW_DAY_MS = 24 * ROW_HOUR_MS
const MAX_ROW_TIMESTAMP = 8_640_000_000_000_000
const ROW_OPEN_PENDING_RELEASE_MS = 700

interface ConversationRowProps {
  conversation: ConversationRowData
  index: number
  themeId: CanonicalThemeId
  active?: boolean
  interactionDisabled?: boolean
  now?: number
  onOpen?: (conversationId: string) => void
  onRenamed?: (restoreFocus: boolean) => void
  onRenameFocus?: (index: number, conversationId: string) => void
  onLayoutHeight?: (conversationId: string, height: number) => void
  searchMatchSummary?: string
  searchMatchFieldLabel?: string
  searchMatchAccessibilitySummary?: string
}

export const ConversationRow = memo(function ConversationRow({ conversation, index, themeId, active = false, interactionDisabled = false, now = Date.now(), onOpen, onRenamed, onRenameFocus, onLayoutHeight, searchMatchSummary, searchMatchFieldLabel, searchMatchAccessibilitySummary }: ConversationRowProps) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { t, i18n } = useTranslation()
  const motion = useMotionPreference(true)
  const { width } = useWindowDimensions()
  const compact = width < 390
  const remove = useChatStore((state) => state.delete)
  const rename = useChatStore((state) => state.rename)
  const pinned = useChatStore((state) => state.pinnedConversationIds.has(conversation.id))
  const setPinned = useChatStore((state) => state.setPinned)
  const select = useChatStore((state) => state.select)
  const dialog = useIsleDialog()
  const { pointerHandlers, onRowPress } = useConversationRowPress()
  const { draft, autoFocus, start, setTitle, readTitle, beginSave, cancel } = useConversationRenameDraft(conversation.id)
  const renaming = !!draft
  const title = draft?.title ?? conversation.title
  const renameSaving = !!draft?.saving
  const [actionsOpen, setActionsOpen] = useState(false)
  const [deleteConfirming, setDeleteConfirming] = useState(false)
  const [pinSaving, setPinSaving] = useState(false)
  const pinPending = useRef(false)
  const pinSession = useMemo(() => actionsOpen && !interactionDisabled ? { id: conversation.id } : null,
    [actionsOpen, conversation.id, interactionDisabled])
  const activePinSession = useRef<typeof pinSession>(null)
  const rowRef = useRef<View>(null)
  const actionsRef = useRef<View>(null)
  const pinRef = useRef<View>(null)
  const saveRef = useRef<View>(null)
  const returnFocusToActions = useRef(false)
  const parkedSaveFocus = useRef(false)
  const parkedPinFocus = useRef(false)
  const deleteOperation = useRef<{ confirmation: AbortController; approved: boolean }>(undefined)
  const openPendingReleaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rowLifetime = useRef<AbortController>(undefined)
  const openPendingRef = useRef(false)
  const [openPending, setOpenPending] = useState(false)
  const lastMessagePreview = conversation.preview || t('conversation.noMessagesYet')
  const displayTitle = conversation.title.trim() || t('conversation.untitled')
  const secondaryPreview = searchMatchSummary ?? lastMessagePreview
  const searchMatchAccessibilityPreview = searchMatchAccessibilitySummary ?? secondaryPreview
  const rowStatusLabel = conversationRowStatusLabel(conversation.status, t)
  const rowStatusTone = conversationRowStatusTone(conversation.status)
  const rowStatusToken = rowStatusTone ? colors.ui.tone[rowStatusTone] : undefined
  const rowMeta = formatConversationUpdatedAt(conversation.updatedAt, now, i18n.language, t)
  const rowStatusMeta = rowStatusLabel ? t('conversation.rowStatusMeta', { status: rowStatusLabel, meta: rowMeta }) : rowMeta
  const rowActiveMeta = active ? t('conversation.rowActiveMeta', { meta: rowStatusMeta }) : rowStatusMeta
  const rowAccessibilityMeta = pinned ? t('conversation.rowPinnedMeta', { meta: rowActiveMeta }) : rowActiveMeta
  const rowAccessibilityValue = useMemo(() => t('conversation.rowAccessibilityValue', {
    preview: searchMatchAccessibilityPreview,
    meta: rowAccessibilityMeta,
  }), [rowAccessibilityMeta, searchMatchAccessibilityPreview, t])
  const matchDescriptionId = useId()
  const describeRowOnWeb = Platform.OS === 'web' && !renaming && (pinned || !!searchMatchSummary)
  const renameInputAccessibilityValue = useMemo(
    () => ({ text: title.trim() || t('conversation.untitled') }),
    [t, title]
  )
  const subtleBorderWidth = colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  const iconActionSurface = colors.ui.semantic.surface.muted
  const iconActionBorder = colors.ui.semantic.chrome.border
  const historyVisualTokens = useMemo<HistoryVisualTokens>(() => ({
    text: colors.text,
    textSecondary: colors.textSecondary,
    textTertiary: colors.textTertiary,
    canvas: colors.ui.semantic.surface.canvas,
    surface: colors.ui.semantic.surface.base,
    surfaceMuted: colors.ui.semantic.surface.muted,
    border: colors.ui.semantic.chrome.border,
    borderStrong: colors.material.strokeStrong,
    accent: colors.ui.icon.accentForeground,
    accentBackground: colors.ui.icon.accentBackground,
    accentBorder: colors.ui.control.primaryBorder,
    dangerBackground: colors.ui.tone.danger.background,
    dangerForeground: colors.ui.tone.danger.foreground,
    dangerBorder: colors.ui.tone.danger.border,
  }), [colors])

  useEffect(() => {
    setActionsOpen(false)
  }, [conversation.id, conversation.title])

  // An accepted write can finish after the row leaves History or reopens its menu.
  useLayoutEffect(() => {
    activePinSession.current = pinSession
    return () => { activePinSession.current = null }
  }, [pinSession])

  useLayoutEffect(() => {
    if (renameSaving || pinSaving) return
    const restorePin = parkedPinFocus.current
    const shouldRestoreFocus = restorePin || (renaming ? parkedSaveFocus.current : returnFocusToActions.current)
    parkedPinFocus.current = false
    parkedSaveFocus.current = false
    returnFocusToActions.current = false
    if (!shouldRestoreFocus) return
    const row = rowRef.current as unknown as HTMLElement | null
    const doc = row?.ownerDocument
    if (!row || !doc) return
    const canRestore = renaming || restorePin ? doc.activeElement === row : doc.activeElement === doc.body || row.contains(doc.activeElement)
    const target = (renaming ? saveRef.current : restorePin && actionsOpen ? pinRef.current : actionsRef.current) as unknown as HTMLElement | null
    if (canRestore) target?.focus({ preventScroll: true })
  }, [renaming, renameSaving, actionsOpen, pinSaving])

  useLayoutEffect(() => {
    const controller = new AbortController()
    rowLifetime.current = controller
    return () => {
      controller.abort()
      deleteOperation.current?.confirmation.abort()
      if (openPendingReleaseTimer.current) clearTimeout(openPendingReleaseTimer.current)
      openPendingReleaseTimer.current = null
    }
  }, [])

  useLayoutEffect(() => {
    if (!interactionDisabled) return
    const operation = deleteOperation.current
    if (!operation || operation.approved) return
    deleteOperation.current = undefined
    operation.confirmation.abort()
    setDeleteConfirming(false)
  }, [interactionDisabled])

  const { active: opening, trigger: openConversation } = useNavigationTrigger(() => {
    if (openPendingRef.current) return
    openPendingRef.current = true
    setOpenPending(true)
    scheduleOpenPendingRelease()
    if (onOpen) {
      onOpen(conversation.id)
      return
    }
    select(conversation.id)
    router.push({ pathname: '/chat/[id]', params: { id: encodeConversationRouteParam(conversation.id), returnTo: 'history' } })
  })
  const rowBusy = deleteConfirming || renameSaving || pinSaving || opening || openPending
  const rowActionDisabled = rowBusy || interactionDisabled
  const rowOpenAccessibilityState = useMemo(
    () => rowActionDisabled ? { selected: active || undefined, disabled: true, busy: true } : active ? { selected: true } : undefined,
    [active, rowActionDisabled]
  )
  const rowActionAccessibilityState = useMemo(
    () => rowActionDisabled ? { disabled: true, busy: true } : undefined,
    [rowActionDisabled]
  )

  function scheduleOpenPendingRelease() {
    if (openPendingReleaseTimer.current) clearTimeout(openPendingReleaseTimer.current)
    openPendingReleaseTimer.current = setTimeout(() => {
      openPendingReleaseTimer.current = null
      openPendingRef.current = false
      setOpenPending(false)
    }, ROW_OPEN_PENDING_RELEASE_MS)
  }

  async function changePin() {
    if (!pinSession || pinSession !== activePinSession.current || rowActionDisabled || pinPending.current) return
    pinPending.current = true
    const row = Platform.OS === 'web' ? rowRef.current as unknown as HTMLElement | null : null
    if (row && row.ownerDocument.activeElement === (pinRef.current as unknown as HTMLElement)) {
      row.focus({ preventScroll: true })
    }
    setPinSaving(true)
    const result = await setPinned(pinSession.id, !pinned).catch(() => 'failed')
    pinPending.current = false
    if (rowLifetime.current?.signal.aborted) return
    setPinSaving(false)
    if (activePinSession.current !== pinSession) return
    parkedPinFocus.current = !!row && row.ownerDocument.activeElement === row
    if (result === 'saved') {
      setActionsOpen(false)
      dialog.toast({ title: t(pinned ? 'conversation.unpinSaved' : 'conversation.pinSaved'), tone: 'mint' })
    } else if (result === 'limit') {
      dialog.toast({ title: t('conversation.pinLimit', { count: CONVERSATION_HISTORY_PIN_LIMIT }), tone: 'amber' })
    } else {
      dialog.toast({ title: t('conversation.pinFailed'), tone: 'danger' })
    }
  }

  function confirmDelete() {
    const signal = rowLifetime.current?.signal
    if (interactionDisabled || deleteOperation.current || !signal || signal.aborted) return
    const operation = { confirmation: new AbortController(), approved: false }
    const confirmationSignal = operation.confirmation.signal
    deleteOperation.current = operation
    setDeleteConfirming(true)
    void (async () => {
      try {
        const confirmed = await dialog.confirm({
          title: t('conversation.deleteTitle'),
          message: t('conversation.deleteConfirmNamed', { title: displayTitle }),
          tone: 'danger',
          confirmLabel: t('common.delete'),
          cancelLabel: t('common.cancel'),
          signal: confirmationSignal,
        })
        if (!confirmed || signal.aborted || confirmationSignal.aborted) return
        operation.approved = true
        setActionsOpen(false)
        if (!await remove(conversation.id)) throw new Error('conversation_delete_not_completed')
        dialog.toast({
          title: t('conversation.deleteCompleted'),
          message: t('conversation.deleteCompletedMessage', { title: displayTitle }),
          tone: 'mint',
          durationMs: 2400,
        })
      } catch {
        if (operation.approved || (!signal.aborted && !confirmationSignal.aborted)) {
          dialog.toast({ title: t('conversation.deleteFailed'), tone: 'danger' })
        }
      } finally {
        if (deleteOperation.current === operation) {
          deleteOperation.current = undefined
          if (!signal.aborted) setDeleteConfirming(false)
        }
      }
    })()
  }

  function submitRename() {
    if (!renaming || rowActionDisabled) return
    const value = readTitle()
    if (value === undefined) return
    const nextTitle = value.trim() || t('conversation.untitled')
    if (nextTitle === displayTitle) { cancelRename(); return }
    const finish = beginSave()
    if (!finish) return
    const signal = rowLifetime.current?.signal
    const row = Platform.OS === 'web' ? rowRef.current as unknown as HTMLElement | null : null
    if (row && saveRef.current && row.ownerDocument.activeElement === (saveRef.current as unknown as HTMLElement)) {
      // Disabling a focused HTML button blurs it. Keep focus in this row without reopening the input keyboard.
      row.focus({ preventScroll: true })
      parkedSaveFocus.current = true
    }
    void (async () => {
      const saved = await rename(conversation.id, nextTitle).catch(() => false)
      if (!finish(saved)) return
      if (!saved) {
        dialog.toast({ title: t('conversation.renameFailed'), tone: 'danger' })
        return
      }
      // Recycling the row ends its focus ownership, not the committed change to search results.
      const restoreFocus = !signal?.aborted && prepareRenameFocus(true)
      onRenamed?.(restoreFocus)
      dialog.toast({
        title: t('conversation.renameSaved'),
        message: t('conversation.renameSavedMessage', { title: nextTitle }),
        tone: 'mint',
        durationMs: 2200,
      })
    })()
  }

  function cancelRename() {
    if (cancel()) prepareRenameFocus(false)
  }

  function prepareRenameFocus(saved: boolean) {
    const row = Platform.OS === 'web' ? rowRef.current as unknown as HTMLElement | null : null
    const doc = row?.ownerDocument
    const ownsFocus = !!row && !!doc && row.contains(doc.activeElement)
    // Search results can unmount during a refresh; the search box remains available.
    returnFocusToActions.current = ownsFocus && !(saved && onRenamed)
    return ownsFocus
  }

  function startRename() {
    if (!start(conversation.title)) return
    setActionsOpen(false)
    onRenameFocus?.(index, conversation.id)
  }

  function reportRowLayout(event: LayoutChangeEvent) {
    onLayoutHeight?.(conversation.id, Math.ceil(event.nativeEvent.layout.height) + ROW_CONTAINER_BOTTOM_SPACING)
  }

  return (
    <MotiView
      {...pointerHandlers}
      ref={rowRef}
      tabIndex={Platform.OS === 'web' ? -1 : undefined}
      onLayout={reportRowLayout}
      animate={{ opacity: rowActionDisabled ? 0.72 : 1, translateY: 0 }}
      transition={{ type: 'timing', duration: motion === 'full' ? motionTokens.duration.fast : 1 }}
      style={{ marginBottom: ROW_CONTAINER_BOTTOM_SPACING }}
    >
      <HistoryRowFrame
        themeId={canonicalThemeId}
        tokens={historyVisualTokens}
        compact={compact}
        index={index}
        active={active}
        content={renaming ? (
          <View style={styles.content}>
            <TextInput
              autoFocus={autoFocus}
              editable={!rowActionDisabled}
              value={title}
              onChangeText={setTitle}
              onSubmitEditing={submitRename}
              onFocus={() => onRenameFocus?.(index, conversation.id)}
              accessibilityLabel={t('conversation.renameAccessibilityLabel', { title: displayTitle })}
              accessibilityHint={t('conversation.saveRenameAccessibilityHint')}
              accessibilityValue={renameInputAccessibilityValue}
              returnKeyType="done"
              blurOnSubmit={Platform.OS !== 'web'}
              style={{
                color: colors.text,
                fontSize: historyRenameInputFontSize(canonicalThemeId),
                fontWeight: '700',
                minHeight: 46,
                paddingHorizontal: 0,
                paddingVertical: 6,
                textAlignVertical: 'center',
              }}
            />
          </View>
        ) : (
          <>
          <IslePressable
            haptic={!rowActionDisabled}
            disabled={rowActionDisabled}
            onPress={rowActionDisabled ? undefined : onRowPress(openConversation)}
            onLongPress={rowActionDisabled ? undefined : onRowPress(startRename)}
            accessibilityRole="button"
            accessibilityLabel={displayTitle}
            accessibilityHint={rowActionDisabled ? undefined : t('conversation.openAccessibilityHint')}
            accessibilityState={rowOpenAccessibilityState}
            accessibilityValue={describeRowOnWeb ? undefined : { text: rowAccessibilityValue }}
            aria-describedby={describeRowOnWeb ? matchDescriptionId : undefined}
            style={styles.content}
          >
            <HistoryRowContent
              themeId={canonicalThemeId}
              tokens={historyVisualTokens}
              title={displayTitle}
              preview={lastMessagePreview}
              meta={rowMeta}
              active={active}
              activeLabel={t('conversation.current')}
              pinnedLabel={pinned ? t('conversation.pinned') : undefined}
              searchMatchSummary={searchMatchSummary}
              searchMatchFieldLabel={searchMatchFieldLabel}
              statusLabel={rowStatusLabel || undefined}
              statusColor={rowStatusToken?.foreground}
            />
          </IslePressable>
          {describeRowOnWeb ? <Text nativeID={matchDescriptionId} style={{ display: 'none' }}>{rowAccessibilityValue}</Text> : null}
          </>
        )}
        actions={renaming ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <IslePressable
              ref={saveRef}
              onPress={rowActionDisabled ? undefined : onRowPress(submitRename)}
              disabled={rowActionDisabled}
              accessibilityRole="button"
              accessibilityLabel={t('common.save')}
              accessibilityHint={t('conversation.saveRenameAccessibilityHint')}
              accessibilityState={rowActionAccessibilityState}
              hitSlop={ROW_ACTION_HIT_SLOP}
              style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: colors.ui.control.primaryBackground, borderWidth: subtleBorderWidth, borderColor: colors.ui.control.primaryBorder, opacity: rowActionDisabled ? 0.55 : 1 }}
            >
              <AppIcon name="check" color={colors.ui.control.primaryForeground} size={17} strokeWidth={appIconStroke.strong} />
            </IslePressable>
            <IslePressable
              onPress={rowActionDisabled ? undefined : onRowPress(cancelRename)}
              disabled={rowActionDisabled}
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
              accessibilityHint={t('conversation.cancelRenameAccessibilityHint')}
              accessibilityState={rowActionAccessibilityState}
              hitSlop={ROW_ACTION_HIT_SLOP}
              style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: iconActionSurface, borderWidth: subtleBorderWidth, borderColor: iconActionBorder, opacity: rowActionDisabled ? 0.55 : 1 }}
            >
              <AppIcon name="close" color={colors.textSecondary} size={17} />
            </IslePressable>
          </View>
        ) : (
          <IslePressable
            ref={actionsRef}
            onPress={rowActionDisabled ? undefined : onRowPress(() => setActionsOpen(current => !current))}
            disabled={rowActionDisabled}
            accessibilityRole="button"
            accessibilityLabel={`${t('messageBubble.actions')}: ${displayTitle}`}
            accessibilityState={rowActionAccessibilityState ?? { expanded: actionsOpen }}
            hitSlop={ROW_ACTION_HIT_SLOP}
            style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 8, opacity: rowActionDisabled ? 0.55 : actionsOpen ? 1 : 0.72 }}
          >
            <AppIcon name={actionsOpen ? 'close' : 'more'} color={actionsOpen ? colors.ui.icon.accentForeground : colors.textSecondary} size={18} strokeWidth={appIconStroke.strong} />
          </IslePressable>
        )}
        expandedActions={actionsOpen && !renaming ? (
          <MotiView
            from={motion === 'full' ? { opacity: 0, translateY: -3 } : { opacity: 1 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: 'timing', duration: motion === 'full' ? 112 : 1 }}
            style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6, marginTop: 9 }}
          >
            <IslePressable
              ref={pinRef}
              onPress={rowActionDisabled ? undefined : onRowPress(() => void changePin())}
              disabled={rowActionDisabled}
              accessibilityRole="button"
              accessibilityLabel={t(pinned ? 'conversation.unpinAccessibilityLabel' : 'conversation.pinAccessibilityLabel', { title: displayTitle })}
              accessibilityState={rowActionAccessibilityState}
              style={{ minWidth: 44, minHeight: 44, maxWidth: '100%', paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: iconActionSurface, borderWidth: subtleBorderWidth, borderColor: iconActionBorder }}
            >
              <Text style={{ color: colors.text, fontSize: 13, fontWeight: '700' }}>{t(pinned ? 'conversation.unpin' : 'conversation.pin')}</Text>
            </IslePressable>
            <IslePressable
              onPress={rowActionDisabled ? undefined : onRowPress(startRename)}
              disabled={rowActionDisabled}
              accessibilityRole="button"
              accessibilityLabel={t('conversation.rename')}
              accessibilityHint={t('conversation.renameAccessibilityHint')}
              accessibilityState={rowActionAccessibilityState}
              style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: iconActionSurface, borderWidth: subtleBorderWidth, borderColor: iconActionBorder }}
            >
              <AppIcon name="edit" color={colors.textSecondary} size={17} strokeWidth={appIconStroke.fine} />
            </IslePressable>
            <IslePressable
              onPress={rowActionDisabled ? undefined : onRowPress(confirmDelete)}
              disabled={rowActionDisabled}
              accessibilityRole="button"
              accessibilityLabel={t('conversation.deleteAccessibilityLabel', { title: displayTitle })}
              accessibilityHint={t('conversation.deleteAccessibilityHint')}
              accessibilityState={rowActionAccessibilityState}
              style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: colors.ui.tone.danger.background, borderWidth: subtleBorderWidth, borderColor: colors.ui.tone.danger.border }}
            >
              <AppIcon name="delete" color={colors.ui.tone.danger.foreground} size={17} strokeWidth={appIconStroke.fine} />
            </IslePressable>
          </MotiView>
        ) : null}
      />
    </MotiView>
  )
}, areConversationRowPropsEqual)

const styles = StyleSheet.create({ content: { flex: 1, minWidth: 0, minHeight: 54 } })

function areConversationRowPropsEqual(previous: ConversationRowProps, next: ConversationRowProps): boolean {
  if (
    !areConversationRowConversationsEqual(previous.conversation, next.conversation) ||
    previous.index !== next.index ||
    previous.themeId !== next.themeId ||
    previous.active !== next.active ||
    previous.interactionDisabled !== next.interactionDisabled ||
    previous.onOpen !== next.onOpen ||
    previous.onRenamed !== next.onRenamed ||
    previous.onRenameFocus !== next.onRenameFocus ||
    previous.onLayoutHeight !== next.onLayoutHeight ||
    previous.searchMatchSummary !== next.searchMatchSummary ||
    previous.searchMatchFieldLabel !== next.searchMatchFieldLabel ||
    previous.searchMatchAccessibilitySummary !== next.searchMatchAccessibilitySummary
  ) return false

  const timestamp = previous.conversation.updatedAt
  return getRelativeTimeRenderToken(timestamp, previous.now ?? Date.now()) === getRelativeTimeRenderToken(timestamp, next.now ?? Date.now())
}

function areConversationRowConversationsEqual(previous: ConversationRowData, next: ConversationRowData): boolean {
  return previous === next || (previous.id === next.id && previous.title === next.title && previous.updatedAt === next.updatedAt
    && previous.preview === next.preview && previous.status === next.status)
}

function getRelativeTimeRenderToken(timestamp: number | undefined, now: number): string {
  if (timestamp === undefined || !Number.isFinite(timestamp) || Math.abs(timestamp) > MAX_ROW_TIMESTAMP) return 'unknown'
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < ROW_MINUTE_MS) return 'just-now'
  if (elapsed < ROW_HOUR_MS) return `minute:${Math.max(1, Math.floor(elapsed / ROW_MINUTE_MS))}`
  if (elapsed < ROW_DAY_MS) return `hour:${Math.max(1, Math.floor(elapsed / ROW_HOUR_MS))}`
  if (elapsed < 7 * ROW_DAY_MS) return `day:${Math.max(1, Math.floor(elapsed / ROW_DAY_MS))}`
  return `date:${new Date(timestamp).toISOString().slice(0, 10)}`
}

function historyRenameInputFontSize(themeId: CanonicalThemeId): number {
  switch (themeId) {
    case 'material':
      return 15
    case 'monet':
      return 16
    case 'liquid-glass':
      return 15.5
    default:
      return 15.5
  }
}

function conversationRowStatusLabel(status: ConversationRowData['status'], t: TFunction): string {
  switch (status) {
    case 'sending':
      return t('conversation.rowStatusSending')
    case 'streaming':
      return t('conversation.rowStatusStreaming')
    case 'error':
      return t('conversation.rowStatusError')
    case 'cancelled':
      return t('conversation.rowStatusCancelled')
    default:
      return ''
  }
}

function conversationRowStatusTone(status: ConversationRowData['status']): 'warning' | 'danger' | undefined {
  switch (status) {
    case 'sending':
    case 'streaming':
    case 'cancelled':
      return 'warning'
    case 'error':
      return 'danger'
    default:
      return undefined
  }
}

function formatConversationUpdatedAt(timestamp: number | undefined, now: number, language: string, t: TFunction): string {
  if (timestamp === undefined || !Number.isFinite(timestamp) || Math.abs(timestamp) > MAX_ROW_TIMESTAMP) return t('conversation.updatedUnknown')
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < ROW_MINUTE_MS) return t('conversation.updatedJustNow')
  if (elapsed < ROW_HOUR_MS) return t('conversation.updatedMinutesAgo', { count: Math.max(1, Math.floor(elapsed / ROW_MINUTE_MS)) })
  if (elapsed < ROW_DAY_MS) return t('conversation.updatedHoursAgo', { count: Math.max(1, Math.floor(elapsed / ROW_HOUR_MS)) })
  if (elapsed < 7 * ROW_DAY_MS) return t('conversation.updatedDaysAgo', { count: Math.max(1, Math.floor(elapsed / ROW_DAY_MS)) })
  return t('conversation.updatedDate', { date: new Date(timestamp).toLocaleDateString(language) })
}

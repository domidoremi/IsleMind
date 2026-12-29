import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AppState, Keyboard, KeyboardAvoidingView, Platform, StyleSheet, View, useWindowDimensions, type GestureResponderEvent } from 'react-native'
import { FlatList, ScrollView } from '@/components/ui/AppScrollView'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { documentLibrary } from '@/bootstrap/documentLibrary'
import { Modal } from '@/components/ui/AppModal'
import { AppBackdrop } from '@/components/ui/AppBackdrop'
import { Text, TextInput } from '@/components/ui/AppText'
import { IsleButton, IslePressable } from '@/components/ui/isle'
import { useAccessibilityFocus } from '@/hooks/useAccessibilityFocus'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { DOCUMENT_ATTACHMENT_TEXT_LIMIT, normalizeDocumentTitleForSearch, readSavedDocumentAttachment, type DocumentRepository, type DocumentSummary } from '@/modules/documents'
import { savedDocumentAttachmentId } from '@/modules/conversations'
import type { Attachment } from '@/types/chatContracts'
import type { SavedDocumentTextSnapshot } from '@/core'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { describeSameTitleDocuments } from '@/presentation/features/documents/documentLibraryPresentation'
import { documentDateLabel } from '@/presentation/features/documents/documentDatePresentation'

type DocumentSelection =
  | { onSelect(attachment: Attachment): void; onSelectRevision?: never }
  | { onSelect?: never; onSelectRevision(value: Pick<SavedDocumentTextSnapshot, 'documentId' | 'revision' | 'title'>): void }

/** A disposable local read. Only the task flow pins a revision; neither draft retains text. */
export function SavedDocumentPicker({ onClose, onSelect, onSelectRevision, selectedIds = [], repository = documentLibrary }: DocumentSelection & {
  onClose: () => void
  selectedIds?: readonly string[]
  repository?: Pick<DocumentRepository, 'list' | 'get'>
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const insets = useSafeAreaInsets()
  const { height, fontScale } = useWindowDimensions()
  const motion = useMotionPreference(true)
  const [query, setQuery] = useState('')
  const [documents, setDocuments] = useState<DocumentSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [listRetry, setListRetry] = useState(0)
  const [previewRetry, setPreviewRetry] = useState(0)
  const [selection, setSelection] = useState<string>()
  const [preview, setPreview] = useState<SavedDocumentTextSnapshot>()
  const [previewError, setPreviewError] = useState<{ message: string; duringAttach: boolean }>()
  const [previewChanged, setPreviewChanged] = useState(false)
  const [checkingAttach, setCheckingAttach] = useState(false)
  const previewReader = useRef<{ confirm(candidate: SavedDocumentTextSnapshot): void; dispose(): void } | undefined>(undefined)
  const attachTarget = useRef({ onSelect, onSelectRevision, selectedIds })
  const headerAction = useRef<View>(null)
  const heading = useRef<Text>(null)
  const previewNotice = useRef<Text>(null)
  const previewScroll = useRef<ScrollView>(null)
  const returnedDocument = useRef<string | undefined>(undefined)
  const returnRow = useRef<View>(null)
  const search = useRef<import('react-native').TextInput>(null)
  const { restore } = useAccessibilityFocus()
  const web = Platform.OS === 'web'
  const android = Platform.OS === 'android'
  const headingWebProps = web ? { tabIndex: -1 as const } : undefined
  const availableHeight = Math.max(0, height - insets.top)
  // In a short reading viewport, reserve fixed space only for returning or closing.
  const shortAndroid = android && (availableHeight - Math.max(16, insets.bottom)) / Math.max(1, fontScale) < 240
  const listObscured = android && selection !== undefined
  useLayoutEffect(() => { attachTarget.current = { onSelect, onSelectRevision, selectedIds } }, [onSelect, onSelectRevision, selectedIds])
  useLayoutEffect(() => {
    if (android && returnedDocument.current !== undefined) {
      // The focused control is no longer exposed when switching panes.
      restore(() => (selection ? heading.current : returnRow.current ?? heading.current) as unknown as GestureResponderEvent['currentTarget'] | null, true)
      return
    }
    if (!web) return
    if (selection) {
      // The activated list row is gone. Keep focus inside the preview.
      (headerAction.current as unknown as HTMLElement | null)?.querySelector<HTMLElement>('button, [role="button"]')?.focus()
    } else if (returnedDocument.current !== undefined) {
      // A virtualized row may not be mounted when returning to a long list.
      (returnRow.current ?? search.current)?.focus()
    }
  }, [android, restore, selection, web])
  useLayoutEffect(() => {
    if (!android || (!previewChanged && !previewError?.duringAttach)) return
    if (shortAndroid || previewError?.duringAttach) previewScroll.current?.scrollTo({ y: 0, animated: false })
    restore(() => previewNotice.current as unknown as GestureResponderEvent['currentTarget'] | null, true)
  }, [android, preview?.revision, previewChanged, previewError, restore, shortAndroid])
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setFailed(false)
    void repository.list({ signal: controller.signal }).then(items => {
      if (!controller.signal.aborted) setDocuments(items)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [repository, listRetry])
  useLayoutEffect(() => {
    setPreview(undefined); setPreviewError(undefined); setPreviewChanged(false); setCheckingAttach(false)
    if (!selection) return
    let pending: { controller: AbortController; candidate?: SavedDocumentTextSnapshot } | undefined
    let reviewed: SavedDocumentTextSnapshot | undefined
    let backgrounded = android && (AppState.currentState === 'background' || AppState.currentState === 'inactive')
    let needsRead = backgrounded
    let disposed = false
    const abortPending = () => {
      pending?.controller.abort()
      pending = undefined
    }
    const dispose = () => {
      // Back takes effect before React can remove the queued Add handler.
      disposed = true
      abortPending()
    }
    const read = (candidate?: SavedDocumentTextSnapshot) => {
      if (disposed || backgrounded || pending) return
      const controller = new AbortController()
      pending = { controller, candidate }
      needsRead = false
      if (candidate) setCheckingAttach(true)
      void readSavedDocumentAttachment(repository, selection, { signal: controller.signal }).then(value => {
        if (controller.signal.aborted) return
        reviewed = value
        setPreview(value)
        setDocuments(items => {
          const previous = items.find(item => item.id === value.documentId)
          if (!previous || (previous.title === value.title && previous.updatedAt === value.updatedAt)) return items
          return items.map(item => item === previous ? { ...item, title: value.title, updatedAt: value.updatedAt } : item)
        })
        if (!candidate) return
        // Show a replacement revision before accepting it.
        if (candidate.revision !== value.revision) { setPreviewChanged(true); return }
        const target = attachTarget.current
        if (target.selectedIds.includes(value.documentId)) return
        if (target.onSelectRevision) return target.onSelectRevision({ documentId: value.documentId, title: value.title, revision: value.revision })
        target.onSelect?.({
          id: savedDocumentAttachmentId(value.documentId), type: 'text', uri: '', name: value.title,
          mimeType: 'text/plain', size: 0, savedDocumentId: value.documentId,
        })
      }).catch(error => {
        if (controller.signal.aborted) return
        reviewed = undefined
        setPreview(undefined); setPreviewChanged(false)
        setPreviewError({ message: error?.reason === 'too-large' ? 'tooLarge'
          : error?.reason === 'empty' ? 'emptyBody' : error?.reason === 'missing' ? 'missingPreview' : 'readFailed', duringAttach: !!candidate })
        if (error?.reason === 'missing') setListRetry(value => value + 1)
      }).finally(() => {
        if (pending?.controller !== controller) return
        pending = undefined
        if (candidate) setCheckingAttach(false)
      })
    }
    previewReader.current = { confirm(candidate) {
      // A delayed Add from another preview must not borrow this preview's selection.
      if (candidate === reviewed) read(candidate)
    }, dispose }
    const subscription = android ? AppState.addEventListener('change', state => {
      if (disposed) return
      if (state === 'background' || state === 'inactive') {
        backgrounded = true
        if (!pending) return
        // Resume a preview read, but never complete an interrupted Add automatically.
        needsRead = !pending.candidate
        abortPending()
        setCheckingAttach(false)
      } else if (state === 'active') {
        backgrounded = false
        if (needsRead) read()
      }
    }) : undefined
    const blurSubscription = android ? AppState.addEventListener('blur', () => {
      // The Modal itself can take Activity focus. Invalidate only a pending Add;
      // neither a prior blur nor returning focus should block or replay a new press.
      if (disposed || !pending?.candidate) return
      abortPending()
      setCheckingAttach(false)
    }) : undefined
    if (!needsRead) read()
    return () => { previewReader.current = undefined; subscription?.remove(); blurSubscription?.remove(); dispose() }
  }, [android, repository, selection, previewRetry])
  const distinctions = useMemo(() => describeSameTitleDocuments(documents, i18n.language,
    number => t('documents.sameTimeNumber', { number })), [documents, i18n.language, t])
  const matches = useMemo(() => {
    const identityQuery = query.trim()
    const titleQuery = normalizeDocumentTitleForSearch(query, i18n.language).trim()
    return documents.filter(item => normalizeDocumentTitleForSearch(item.title, i18n.language).includes(titleQuery) || item.id.includes(identityQuery))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  }, [documents, query, i18n.language])
  const dismiss = () => { previewReader.current?.dispose(); onClose() }
  const close = () => {
    if (!selection) { dismiss(); return }
    previewReader.current?.dispose()
    setSelection(undefined)
  }
  const retry = (read: 'list' | 'preview', event: GestureResponderEvent) => {
    // Move focus before the activated button disappears; preserve another control's focus.
    if (web) {
      const trigger = event?.currentTarget as unknown as HTMLElement | undefined
      if (trigger && trigger.ownerDocument?.activeElement === trigger) {
        (heading.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    const setAttempt = read === 'list' ? setListRetry : setPreviewRetry
    setAttempt(value => value + 1)
    // Retry disappears during the read. Keep screen-reader focus inside the picker.
    if (android) restore(() => heading.current as unknown as GestureResponderEvent['currentTarget'] | null, true)
  }
  const select = () => {
    if (!preview || preview.documentId !== selection || selectedIds.includes(selection)) return
    previewReader.current?.confirm(preview)
  }
  const hint = <Text style={[typography.caption, { color: colors.textSecondary }]}>{t(onSelectRevision ? 'taskScope.hint' : 'chat.savedDocuments.hint')}</Text>
  const changeNotice = preview && previewChanged ? <Text ref={android ? previewNotice : undefined} accessible={android || undefined}
    accessibilityRole="alert" accessibilityLiveRegion={android ? undefined : 'polite'}
    style={[typography.body, { color: colors.text }]}>{t('chat.savedDocuments.previewChanged')}</Text> : null
  const focusPreviewError = android && previewError?.duringAttach
  const retryPreview = previewError ? <IsleButton label={t('common.retry')} onPress={event => retry('preview', event)} /> : null
  const attach = <IsleButton testID="saved-document-attach" label={t(onSelectRevision ? 'taskScope.use' : 'chat.savedDocuments.attach')}
    busy={checkingAttach} disabled={!preview || (selection !== undefined && selectedIds.includes(selection))} onPress={select} />
  const searchInput = <TextInput ref={search} testID="saved-document-search" value={query} onChangeText={setQuery} editable={!listObscured}
    accessibilityLabel={t('chat.savedDocuments.search')} placeholder={t('chat.savedDocuments.search')}
    placeholderTextColor={colors.textTertiary} style={[typography.body, { color: colors.text, minHeight: 48,
      borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, borderRadius: colors.ui.radius.field, paddingHorizontal: 12 }]} />
  const listStatus = loading ? <AppLoadingIndicator accessibilityLabel={t('common.loading')} /> : failed ? <>
    <Text accessibilityRole="alert" style={[typography.body, { color: colors.text }]}>{t('chat.savedDocuments.readFailed')}</Text>
    <IsleButton label={t('common.retry')} onPress={event => retry('list', event)} />
  </> : null
  // React Native Web only traps focus and handles Escape after its fade completes.
  return <Modal visible transparent accessibilityLabel={t('chat.savedDocuments.title')}
    animationType={!web && motion === 'full' ? 'fade' : 'none'} onRequestClose={() => {
    // Only the list can own the keyboard; keyboardDidHide may arrive after Back in the preview.
    if (android && !selection && Keyboard.isVisible()) Keyboard.dismiss(); else close()
  }}>
    <View testID="saved-document-picker" accessibilityViewIsModal style={{ flex: 1 }}>
      <AppBackdrop onPress={dismiss} style={[StyleSheet.absoluteFill, { backgroundColor: colors.backdrop }]} />
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, justifyContent: 'flex-end', alignItems: 'center' }}>
        <WorkspaceSurface role="reading" style={{ width: '100%', maxWidth: 760, height: shortAndroid ? availableHeight : Math.max(160, availableHeight - 32),
          maxHeight: '100%', backgroundColor: colors.ui.semantic.surface.base, padding: 16, paddingBottom: Math.max(16, insets.bottom), gap: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text {...headingWebProps} ref={android || web ? heading : undefined} accessible={android || undefined} accessibilityRole="header"
              style={[typography.title, { flex: 1, color: colors.text }]}>{t('chat.savedDocuments.title')}</Text>
            <View ref={headerAction}>
              <IsleButton compact label={t(selection ? 'common.back' : 'common.close')} onPress={close} />
            </View>
          </View>
          {!shortAndroid ? hint : null}
          <View style={{ flex: 1 }}>
            {selection ? <View style={[styles.pane, listObscured && StyleSheet.absoluteFill]}>
              <ScrollView ref={previewScroll} style={{ flex: 1 }} contentContainerStyle={{ gap: 12, paddingBottom: 16 }} keyboardShouldPersistTaps="handled">
                {preview ? <>
                  {shortAndroid ? changeNotice : null}
                  <Text selectable style={[typography.headline, { color: colors.text }]}>{preview.title}</Text>
                  {shortAndroid ? attach : null}
                  <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>
                    {distinctions.get(preview.documentId) ?? documentDateLabel(preview.updatedAt, i18n.language)}
                  </Text>
                  {shortAndroid ? hint : null}
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('chat.savedDocuments.preview', { count: preview.text.length })}</Text>
                  <Text selectable testID="saved-document-preview" style={[typography.body, { color: colors.text }]}>{preview.text.slice(0, 1600)}</Text>
                  {preview.text.length > 1600 ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{t(onSelectRevision ? 'taskScope.previewLimited' : 'chat.savedDocuments.previewLimited')}</Text> : null}
                </> : previewError ? <>
                  <Text ref={focusPreviewError ? previewNotice : undefined} accessible={focusPreviewError || undefined}
                    accessibilityRole="alert" style={[typography.body, { color: colors.text }]}>{t(`chat.savedDocuments.${previewError.message}`, { count: DOCUMENT_ATTACHMENT_TEXT_LIMIT })}</Text>
                  {shortAndroid ? retryPreview : null}
                </>
                  : <AppLoadingIndicator accessibilityLabel={t('common.loading')} />}
              </ScrollView>
              {!shortAndroid ? <>{changeNotice}{retryPreview}{attach}</> : null}
            </View> : null}
            {/* Preserve Android's scroll position and the original focus target under the preview. */}
            {(!selection || android) ? <View style={[styles.pane, listObscured && styles.obscured]}
              pointerEvents={listObscured ? 'none' : undefined}
              importantForAccessibility={listObscured ? 'no-hide-descendants' : undefined}>
              {!shortAndroid ? <>{searchInput}{listStatus}</> : null}
              <FlatList testID="saved-document-results" data={failed || loading ? [] : matches} keyExtractor={item => item.id} keyboardShouldPersistTaps="handled"
                initialNumToRender={12} windowSize={5} style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 16 }}
                ListHeaderComponent={shortAndroid ? <View style={styles.listHeader}>{listStatus}{searchInput}{hint}</View> : undefined}
                ListEmptyComponent={!loading && !failed ? <Text style={[typography.body, { color: colors.textSecondary }]}>{t(query.trim() ? 'chat.savedDocuments.noMatches' : 'chat.savedDocuments.empty')}</Text> : null}
                renderItem={({ item }) => {
                  const selected = selectedIds.includes(item.id)
                  const disabled = listObscured || selected
                  const distinction = distinctions.get(item.id)
                  return <IslePressable ref={(android || web) && returnedDocument.current === item.id ? returnRow : undefined}
                    testID={`saved-document-choice-${item.id}`} accessibilityRole="button"
                    accessibilityLabel={distinction ? `${item.title} · ${distinction}` : item.title}
                    accessibilityState={{ disabled, selected }}
                    disabled={disabled} onPress={() => { Keyboard.dismiss(); returnedDocument.current = item.id; setSelection(item.id) }}
                    style={{ minHeight: 64, paddingVertical: 12, gap: 4, opacity: selected ? 0.5 : 1,
                      borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
                    <Text numberOfLines={2} style={[typography.label, { color: colors.text }]}>{item.title}</Text>
                    <Text style={[typography.caption, { color: colors.textSecondary }]}>{distinction ?? documentDateLabel(item.updatedAt, i18n.language)}</Text>
                  </IslePressable>
                }} />
            </View> : null}
          </View>
        </WorkspaceSurface>
      </KeyboardAvoidingView>
    </View>
  </Modal>
}

const styles = StyleSheet.create({
  pane: { flex: 1, gap: 12 },
  listHeader: { gap: 12, paddingBottom: 12 },
  obscured: { opacity: 0 },
})

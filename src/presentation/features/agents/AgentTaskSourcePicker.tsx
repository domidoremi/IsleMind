import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Keyboard, KeyboardAvoidingView, Platform, StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useTranslation } from 'react-i18next'
import { AppBackdrop } from '@/components/ui/AppBackdrop'
import { AppIcon } from '@/components/ui/AppIcon'
import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { Modal } from '@/components/ui/AppModal'
import { FlatList } from '@/components/ui/AppScrollView'
import { Text, type TextInput } from '@/components/ui/AppText'
import { FeedbackAnnouncement } from '@/components/ui/FeedbackGlyph'
import { IsleButton, IsleIconButton, IslePressable, IsleSearchField } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { ConversationSummary, ConversationSummaryReader } from '@/modules/conversations'
import { normalizeSearchText } from '@/utils/text'

const SOURCE_PAGE_SIZE = 24
const SOURCE_SEARCH_DELAY_MS = 150

/** The picker reads saved conversations without changing the selected chat or History's pagination. */
export function AgentTaskSourcePicker({ repository, onClose, onSelect, onOpenChat }: {
  repository: ConversationSummaryReader
  onClose(): void
  onSelect(id: string): void
  onOpenChat(): void
}) {
  const { t } = useTranslation()
  const { colors, design } = useAppTheme()
  const insets = useSafeAreaInsets()
  const [query, setQuery] = useState('')
  const moved = useRef(false)
  const titleRef = useRef<View>(null)
  const searchRef = useRef<TextInput>(null)
  const needle = normalizeSearchText(query)
  const untitledTitle = t('conversation.untitled')
  const web = Platform.OS === 'web'
  const dialogLabel = t('taskExperience.chooseSource')

  const move = (action: () => void) => {
    if (moved.current) return
    moved.current = true
    Keyboard.dismiss()
    action()
  }
  const close = () => move(onClose)
  return <Modal visible transparent animationType="none" onRequestClose={close} statusBarTranslucent navigationBarTranslucent
    accessibilityLabel={web ? dialogLabel : undefined}>
    <View style={styles.modal}>
      <AppBackdrop onPress={close} style={[StyleSheet.absoluteFill, { backgroundColor: colors.backdrop }]} />
      <KeyboardAvoidingView pointerEvents="box-none" behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.modal}>
        <View testID="agent-task-source-picker" accessibilityViewIsModal role={web ? undefined : 'dialog'} aria-modal={web ? undefined : true}
          accessibilityLabel={web ? undefined : dialogLabel}
          style={[styles.sheet, { paddingBottom: Math.max(12, insets.bottom), marginTop: insets.top,
            backgroundColor: colors.material.sheet.surface, borderColor: colors.material.sheet.border, borderRadius: colors.ui.radius.modal }]}>
          <View style={styles.header}>
            <View ref={titleRef} accessible accessibilityRole="header" tabIndex={-1} style={{ flex: 1 }}>
              <Text style={[design.semantic.typography.title, { color: colors.text }]}>{dialogLabel}</Text>
            </View>
            <IsleIconButton label={t('common.close')} onPress={close}>
              {color => <AppIcon name="close" size={18} color={color} />}
            </IsleIconButton>
          </View>
          <IsleSearchField testID="agent-task-source-search" inputRef={searchRef} value={query} onChangeText={setQuery}
            onClear={web ? () => searchRef.current?.focus() : undefined}
            maxLength={200} autoCorrect={false} autoCapitalize="none" clearAccessibilityLabel={t('common.clearSearch')}
            placeholder={t('taskExperience.searchSource')} accessibilityLabel={t('taskExperience.searchSource')} />
          {/* Only the results reset on a new search; the input keeps focus and selection. */}
          <AgentTaskSourceResults key={JSON.stringify([needle, untitledTitle])} repository={repository}
            query={needle} untitledTitle={untitledTitle} titleRef={titleRef} onSelect={id => move(() => onSelect(id))} onOpenChat={() => move(onOpenChat)} />
        </View>
      </KeyboardAvoidingView>
    </View>
  </Modal>
}

type SourceResults = { rows: ConversationSummary[]; cursor?: string; phase: 'loading' | 'ready' | 'failed'; added?: number }
const emptyResults: SourceResults = { rows: [], phase: 'loading' }

function AgentTaskSourceResults({ repository, query, untitledTitle, titleRef, onSelect, onOpenChat }: {
  repository: ConversationSummaryReader; query: string; untitledTitle: string; titleRef: RefObject<View | null>
  onSelect(id: string): void; onOpenChat(): void
}) {
  const { t, i18n } = useTranslation()
  const { colors, design } = useAppTheme()
  const [results, setResults] = useState(emptyResults)
  const [pageCursor, setPageCursor] = useState<string>()
  const [retry, setRetry] = useState(0)
  const pending = useRef(false)
  const footerRef = useRef<View>(null)
  const lastRowRef = useRef<View>(null)
  const { rows, cursor, phase, added } = results
  const web = Platform.OS === 'web'

  useLayoutEffect(() => { if (phase !== 'loading') pending.current = false }, [phase])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const load = async () => {
      try {
        const { summaries, hasMore, nextCursor } = await repository.loadSummaryPage({
          cursor: pageCursor, limit: SOURCE_PAGE_SIZE, query, untitledTitle, signal,
        })
        if (signal.aborted) return
        const footer = footerRef.current as unknown as HTMLElement | null
        if (web && footer && footer.ownerDocument?.activeElement === footer) {
          // Tab proceeds from the previous page into the appended rows. If the
          // row is outside the render window, keep focus inside the dialog.
          (lastRowRef.current ?? titleRef.current)?.focus()
        }
        setResults(previous => {
          const rows = pageCursor ? [...previous.rows] : []
          const seen = new Set(rows.map(source => source.id))
          for (const source of summaries) {
            if (seen.has(source.id)) continue
            seen.add(source.id)
            rows.push(source)
          }
          return { rows, cursor: hasMore && nextCursor !== pageCursor ? nextCursor : undefined, phase: 'ready',
            added: pageCursor ? rows.length - previous.rows.length : undefined }
        })
      } catch {
        if (!signal.aborted) setResults(previous => ({ ...previous, phase: 'failed' }))
      }
    }
    const timer = query && !pageCursor && !retry ? setTimeout(() => { void load() }, SOURCE_SEARCH_DELAY_MS) : undefined
    if (timer === undefined) void load()
    return () => { clearTimeout(timer); controller.abort() }
  }, [repository, query, untitledTitle, titleRef, pageCursor, retry, web])

  const requestPage = (event: GestureResponderEvent) => {
    if (pending.current || phase === 'loading' || (phase === 'ready' && !cursor)) return
    pending.current = true
    if (web) {
      const button = event.currentTarget as unknown as HTMLElement | null
      if (button && button.ownerDocument?.activeElement === button) {
        (footerRef.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    setResults(previous => ({ ...previous, phase: 'loading' }))
    if (phase === 'failed') setRetry(value => value + 1)
    else setPageCursor(cursor)
  }
  const announcement = phase === 'ready' && added !== undefined
    ? [added || cursor ? t('taskExperience.sourcesAdded', { count: added }) : '', cursor ? '' : t('taskExperience.noOlderSources')].filter(Boolean).join(' ')
    : undefined
  const lastId = rows.at(-1)?.id

  return <>
    <FeedbackAnnouncement message={announcement} receiptKey={pageCursor} testID="agent-task-source-page-announcement" />
    <FlatList data={rows} keyExtractor={source => source.id} keyboardShouldPersistTaps="handled" initialNumToRender={12}
    style={styles.list} contentContainerStyle={{ paddingBottom: 8 }}
    ListEmptyComponent={phase !== 'ready' ? null : <View style={styles.empty}>
      <Text accessibilityLiveRegion="polite" style={[design.semantic.typography.body, { color: colors.textSecondary }]}>
        {t(query ? 'taskExperience.noSourceMatches' : 'taskExperience.noSources')}
      </Text>
      {!query ? <IsleButton compact label={t('taskExperience.goToChat')} onPress={onOpenChat} /> : null}
    </View>}
    ListFooterComponent={phase !== 'ready' || cursor ? <View ref={footerRef} testID="agent-task-source-page-status"
      tabIndex={web ? -1 : undefined}>
      {phase === 'loading' ? <AppLoadingIndicator style={styles.empty} /> : phase === 'failed' ? <View style={styles.empty}>
        <Text accessibilityRole="alert" style={[design.semantic.typography.body, { color: colors.ui.tone.danger.foreground }]}>
          {t('taskExperience.sourceReadFailed')}
        </Text>
        <IsleButton compact label={t('common.retry')} onPress={requestPage} />
      </View> : <IsleButton compact testID="agent-task-sources-more" label={t('taskExperience.moreSources')}
        style={{ alignSelf: 'center', marginTop: 8 }} onPress={requestPage} />}
    </View> : null}
    renderItem={({ item }) => {
      const date = new Date(item.updatedAt)
      const dateLabel = Number.isFinite(date.getTime()) ? date.toLocaleDateString(i18n?.resolvedLanguage ?? i18n?.language) : '—'
      return <IslePressable ref={web && item.id === lastId ? lastRowRef : undefined}
      testID={`agent-task-source-${item.id}`} accessibilityRole="button"
      onPress={() => onSelect(item.id)} style={[styles.row, { borderBottomColor: colors.ui.section.divider }]}>
      <AppIcon name="conversation" size={18} color={colors.textSecondary} />
      <View style={styles.rowCopy}>
        <Text numberOfLines={2} style={[design.semantic.typography.label, { color: colors.text }]}>{item.title.trim() || untitledTitle}</Text>
        <Text style={[design.semantic.typography.caption, { color: colors.textSecondary }]}>
          {dateLabel}
        </Text>
      </View>
      <AppIcon name="back-next" size={16} color={colors.textTertiary} />
    </IslePressable>
    }} />
  </>
}

const styles = StyleSheet.create({
  modal: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
  sheet: { height: '78%', width: '100%', maxWidth: 560, minWidth: 0, gap: 8, borderWidth: StyleSheet.hairlineWidth, padding: 12 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  list: { flex: 1, minHeight: 0 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 16 },
  row: { minHeight: 56, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 8, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  rowCopy: { flex: 1, minWidth: 0, gap: 2 },
})
